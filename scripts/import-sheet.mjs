// Imports generated AI tiles from the "CarBingoData" spreadsheet into the project:
// for every Catalog row that is marked generated (K) but not yet added (L), it
// moves <id>.png from your Downloads folder to content/items/<id>/master.png and
// writes a schema-valid item.json (category / subcategory / difficulty resolved
// through the enums below, prompt copied verbatim for provenance).
//
//   node scripts/import-sheet.mjs [--dry-run]
//     [--sheet <path.xlsx>] [--sheet-name Catalog] [--downloads <dir>]
//
// It NEVER touches the spreadsheet (read-only) and NEVER overwrites an existing
// item.json, so it is safe to re-run — it just reports which rows to tick as
// "Added to project" once you've verified the import. Colours (F–I) are prompt-only
// and are not stored. After importing, run `npm run content` to build the tiles.
//
// The .xlsx is read with a tiny built-in ZIP+XML reader (no npm dependency): an
// xlsx is a ZIP of XML parts, and we only need sharedStrings + two worksheets.

import { readFileSync } from 'node:fs';
import { mkdir, writeFile, rename, copyFile, unlink, access } from 'node:fs/promises';
import { inflateRawSync } from 'node:zlib';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import Ajv2020 from 'ajv/dist/2020.js';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ITEMS_DIR = join(ROOT, 'content', 'items');
const CONFIG = join(ROOT, 'content', 'catalog.config.json');
const SCHEMA = join(ROOT, 'content', 'schema', 'item.schema.json');

// --- CLI / config -----------------------------------------------------------
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
// A flag that is PRESENT but has no value (end of argv) or is immediately followed
// by another --flag is a user mistake, not "use the default" — fail loudly so we
// never silently operate on the wrong (default) spreadsheet.
const opt = (name, def) => {
  const i = argv.indexOf(name);
  if (i < 0) return def;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) throw new Error(`${name} requires a value (e.g. ${name} <value>)`);
  return v;
};
const DRY_RUN = flag('--dry-run');
const DEFAULT_SHEET = 'C:/Users/ZGP/OneDrive - Storebrand/PRIVATE/BilBingo/CarBingoData.xlsx';
let SHEET, SHEET_NAME, DOWNLOADS;
try {
  SHEET = opt('--sheet', process.env.SHEET ?? DEFAULT_SHEET);
  SHEET_NAME = opt('--sheet-name', process.env.SHEET_NAME ?? 'Catalog');
  DOWNLOADS = opt('--downloads', process.env.DOWNLOADS ?? join(homedir(), 'Downloads'));
} catch (e) {
  console.error(`✗ ${e.message}`);
  process.exit(1);
}

// --- taxonomy enums (the "enum-like types in code" the sheet's dropdowns mirror) --
// Categories are single-sourced from catalog.config.json (see catIds below). The
// spreadsheet stores UPPERCASE tokens (ANIMALS, RURAL_STRUCTURES, …); the id is the
// lowercased token. Subcategories are a controlled vocabulary per category — grow
// this when you add a new SubCategory to the sheet's Categories tab (a non-fatal
// drift warning fires if the sheet gets ahead of this list).
const SUBCATEGORIES = {
  road_signs: ['warning', 'prohibition', 'info', 'mandatory', 'priority'],
  vehicles: ['bus', 'car', 'farm', 'recreational', 'truck'],
  animals: ['livestock', 'wild'],
  nature: ['terrain', 'water', 'sky'],
  buildings: ['civic', 'coastal', 'infrastructure', 'roadside', 'rural_structures'],
};
// Difficulty is a word in the sheet (VALUE 1–5 in the Categories tab); item.json
// keeps the integer value.
const DIFFICULTY = { 'very easy': 1, easy: 2, medium: 3, hard: 4, 'very hard': 5 };

// Region controlled vocabulary (Catalog column N). The sheet stores an UPPERCASE
// token (like categories); the stored tag is the lowercased token. 'misc' is the
// catch-all: the PLANNED region filter admits items for the SELECTED region PLUS
// 'misc' (see board_generator.dart _regionOk). An unknown region hard-fails that
// row, exactly like an unknown category. (While this set was empty, values were
// accepted unvalidated with a warning; now that it's populated, validation is
// strict.)
const REGIONS = new Set(['highway', 'city', 'rural', 'nature', 'misc']);

// Fixed provenance for AI tiles (STYLE.md / locked decision: ChatGPT 5.5).
const AI_SOURCE = 'ai:openai-chatgpt-5.5';

// Catalog worksheet column → field. Colours (F–I) are prompt-only and not stored.
// Weight (M) is an optional 1..5 sampling weight; Region (N) is an optional single
// region tag. Both blank/absent keep the old defaults (weight 1, regions ['*']), so
// rows written before either column existed still import unchanged.
const COL = {
  nameNb: 'A', id: 'B', category: 'C', subcategory: 'D', difficulty: 'E',
  prompt: 'J', generated: 'K', added: 'L', weight: 'M', region: 'N',
};

// ============================================================================
// Minimal ZIP reader (central-directory based) — returns raw XML part buffers.
// ============================================================================
function openZip(buf) {
  const EOCD = 0x06054b50;
  const min = Math.max(0, buf.length - 22 - 0xffff);
  let p = buf.length - 22;
  for (; p >= min; p--) if (buf.readUInt32LE(p) === EOCD) break;
  if (p < min) throw new Error('not a valid .xlsx (no ZIP end-of-central-directory record)');
  const count = buf.readUInt16LE(p + 10);
  let offset = buf.readUInt32LE(p + 16);
  if (offset === 0xffffffff || count === 0xffff) throw new Error('ZIP64 archives are not supported');
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt ZIP central directory');
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const localOffset = buf.readUInt32LE(offset + 42);
    const name = buf.toString('utf8', offset + 46, offset + 46 + nameLen);
    entries.set(name, { method, compSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return { buf, entries };
}

function readPart(zip, name) {
  const e = zip.entries.get(name);
  if (!e) throw new Error(`missing part in xlsx: ${name}`);
  const { buf } = zip;
  if (buf.readUInt32LE(e.localOffset) !== 0x04034b50) throw new Error(`corrupt local header: ${name}`);
  const nameLen = buf.readUInt16LE(e.localOffset + 26);
  const extraLen = buf.readUInt16LE(e.localOffset + 28);
  const start = e.localOffset + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return data.toString('utf8'); // stored
  if (e.method === 8) return inflateRawSync(data).toString('utf8'); // deflate
  throw new Error(`unsupported ZIP compression method ${e.method} for ${name}`);
}

// ============================================================================
// Minimal XML helpers for the SpreadsheetML we need.
// ============================================================================
function decodeXml(s) {
  return s.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : m;
    }
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e] ?? m;
  });
}

// Concatenate every <t> run inside a container (handles rich-text <r><t> and empty <t/>).
function collectText(inner) {
  let text = '';
  const re = /<t\b[^>]*?(?:\/>|>([\s\S]*?)<\/t>)/g;
  let m;
  while ((m = re.exec(inner))) text += m[1] != null ? decodeXml(m[1]) : '';
  return text;
}

function parseSharedStrings(zip) {
  if (!zip.entries.has('xl/sharedStrings.xml')) return [];
  const xml = readPart(zip, 'xl/sharedStrings.xml');
  const out = [];
  const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
  let m;
  while ((m = re.exec(xml))) out.push(m[1] != null ? collectText(m[1]) : '');
  return out;
}

// Resolve a sheet name → its worksheet part path via workbook rels.
function resolveSheetPath(zip, sheetName) {
  const wb = readPart(zip, 'xl/workbook.xml');
  const tag = new RegExp(`<sheet\\b[^>]*\\bname="${sheetName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"[^>]*/?>`).exec(wb);
  if (!tag) throw new Error(`worksheet "${sheetName}" not found in workbook`);
  const rid = /\br:id="([^"]+)"/.exec(tag[0]);
  if (!rid) throw new Error(`worksheet "${sheetName}" has no r:id`);
  const rels = readPart(zip, 'xl/_rels/workbook.xml.rels');
  const rel = new RegExp(`<Relationship\\b[^>]*\\bId="${rid[1]}"[^>]*/?>`).exec(rels);
  if (!rel) throw new Error(`relationship ${rid[1]} not found`);
  let target = /\bTarget="([^"]+)"/.exec(rel[0])[1].replace(/^\//, '');
  if (!target.startsWith('xl/')) target = 'xl/' + target;
  return target;
}

// Parse a worksheet into rows: [{ rowNum, cells: { A: value, ... } }]. Cell values
// are string | number | boolean | null (shared strings and cached formula results
// both resolve to their displayed value).
function parseSheet(zip, path, shared) {
  const xml = readPart(zip, path);
  const rows = [];
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const rowNum = Number((/\br="(\d+)"/.exec(rm[1]) || [])[1]);
    const cells = {};
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = cellRe.exec(rm[2]))) {
      const attrs = cm[1];
      const inner = cm[2]; // undefined => self-closing (empty) cell
      const ref = /\br="([A-Z]+)\d+"/.exec(attrs);
      if (!ref) continue;
      const t = (/\bt="([^"]+)"/.exec(attrs) || [, ''])[1];
      let value = null;
      if (inner != null) {
        if (t === 'inlineStr') {
          value = collectText(inner);
        } else {
          const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
          const raw = vm ? vm[1] : null;
          if (raw == null) value = null;
          else if (t === 's') value = shared[Number(raw)] ?? null;
          else if (t === 'b') value = raw === '1';
          else if (t === 'e') value = null; // error result
          else if (t === 'str') value = decodeXml(raw); // cached formula string
          else value = Number(raw); // numeric / general
        }
      }
      cells[ref[1]] = value;
    }
    rows.push({ rowNum, cells });
  }
  return rows;
}

// ============================================================================
// Field resolution.
// ============================================================================
const config = JSON.parse(readFileSync(CONFIG, 'utf8'));
const catIds = new Set(config.categories.map((c) => c.id));

const asText = (v) => (v == null ? '' : String(v).trim());

function resolveCategory(v) {
  const id = asText(v).toLowerCase();
  if (!id) throw new Error('missing category');
  if (!catIds.has(id)) throw new Error(`unknown category "${v}" (not in catalog.config.json)`);
  return id;
}
function resolveSubcategory(v, categoryId) {
  const id = asText(v).toLowerCase();
  if (!id) return null;
  const allowed = SUBCATEGORIES[categoryId] || [];
  if (!allowed.includes(id)) throw new Error(`unknown subcategory "${v}" for category "${categoryId}"`);
  return id;
}
function resolveDifficulty(v) {
  const s = asText(v);
  if (/^[1-5]$/.test(s)) return Number(s);
  const n = DIFFICULTY[s.toLowerCase()];
  if (!n) throw new Error(`unknown difficulty "${v}" (expected VERY EASY..VERY HARD or 1..5)`);
  return n;
}
// Integer sampling weight 1..5 (Catalog column M), mirroring the difficulty field.
// Blank/absent => 1 (schema default); anything outside 1..5 is a sheet mistake, not
// a silent fallback. (The schema itself allows any weight >= 1, so lift the upper
// bound here if you ever want a heavier weight than 5.)
function resolveWeight(v) {
  const s = asText(v);
  if (!s) return 1;
  if (/^[1-5]$/.test(s)) return Number(s);
  throw new Error(`invalid weight "${v}" (expected 1..5, or blank for 1)`);
}
// Column N -> the item's `regions` array. Per the "data-only" decision, a specific
// region is stored ALONGSIDE '*', so the item stays globally selectable (the
// generator only admits items whose regions contain '*') and the tag is metadata
// for future region filtering. Blank => everywhere (['*']). Returns { regions,
// unvalidated } so the caller can warn (with row context) when the vocab is unset.
function resolveRegions(v) {
  const id = asText(v).toLowerCase();
  if (!id) return { regions: ['*'], unvalidated: false };
  if (REGIONS.size && !REGIONS.has(id)) throw new Error(`unknown region "${v}" (not in REGIONS vocabulary — add it to import-sheet.mjs)`);
  return { regions: ['*', id], unvalidated: REGIONS.size === 0 };
}
// "speed_limit_80" -> "Speed limit 80" (no English display column in the sheet).
function deriveEnName(id) {
  const s = id.replace(/_/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const exists = (p) => access(p).then(() => true).catch(() => false);
async function moveFile(src, dst) {
  try {
    await rename(src, dst);
  } catch (e) {
    if (e.code === 'EXDEV') {
      await copyFile(src, dst);
      await unlink(src);
    } else throw e;
  }
}

// ============================================================================
// Main.
// ============================================================================
function fail(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

// Reading AND parsing the workbook share one friendly guard: a bad worksheet name,
// a ZIP64/corrupt archive, or a half-synced OneDrive file should print one clean
// line, not a raw stack trace.
let zip, shared, rows;
try {
  zip = openZip(readFileSync(SHEET));
  shared = parseSharedStrings(zip);
  rows = parseSheet(zip, resolveSheetPath(zip, SHEET_NAME), shared);
} catch (e) {
  fail(`cannot read spreadsheet "${SHEET}" (worksheet "${SHEET_NAME}"): ${e.message}`);
}

// Non-fatal cross-check: warn if the sheet's Categories tab has taxonomy the code
// enums don't (so the enums above never silently go stale as the catalog grows).
try {
  const catRows = parseSheet(zip, resolveSheetPath(zip, 'Categories'), shared);
  const header = (catRows.find((r) => r.rowNum === 1) || { cells: {} }).cells;
  for (const [col, cat] of Object.entries(header)) {
    if (col === 'A') continue; // "ALLOWED CATEGORIES" label column
    const catId = asText(cat).toLowerCase();
    if (!catIds.has(catId)) continue; // not a category header (colour/difficulty tables etc.)
    const inSheet = catRows
      .filter((r) => r.rowNum > 1)
      .map((r) => asText(r.cells[col]).toLowerCase())
      .filter(Boolean);
    const known = new Set(SUBCATEGORIES[catId] || []);
    const missing = inSheet.filter((s) => !known.has(s));
    if (missing.length) {
      console.warn(`⚠ taxonomy drift: ${catId} subcategories in sheet not in code enum: ${[...new Set(missing)].join(', ')} (add them to SUBCATEGORIES)`);
    }
  }
} catch (e) {
  console.warn(`⚠ taxonomy cross-check skipped: ${e.message}`);
}

// Schema validator (reused from the content pipeline).
const ajv = new Ajv2020({ allErrors: true, strict: true, allowMatchingProperties: true });
const validate = ajv.compile(JSON.parse(readFileSync(SCHEMA, 'utf8')));

const acquiredAt = new Date().toISOString().slice(0, 10);
const imported = [];
const skipped = [];
const warnings = [];
const errors = [];
const seenIds = new Set(); // catch the same id on two rows (copy/paste slips)

for (const { rowNum, cells } of rows) {
  if (rowNum <= 1) continue; // header
  const id = asText(cells[COL.id]);
  if (!id) continue; // blank row
  const where = `row ${rowNum} (${id})`;

  try {
    if (cells[COL.added] === true) {
      skipped.push(`${where}: already added (L=TRUE)`);
      continue;
    }
    if (cells[COL.generated] !== true) {
      skipped.push(`${where}: not generated yet (K≠TRUE)`);
      continue;
    }
    if (!/^[a-z0-9_]+$/.test(id)) throw new Error(`invalid id "${id}" (must match ^[a-z0-9_]+$)`);
    if (seenIds.has(id)) throw new Error(`duplicate id "${id}" on multiple sheet rows — fix the sheet`);
    seenIds.add(id);

    const dir = join(ITEMS_DIR, id);
    const itemFile = join(dir, 'item.json');
    const masterFile = join(dir, 'master.png');
    // A row is "done" only when BOTH halves are present. If exactly one is missing
    // (e.g. a run interrupted between the two writes), we complete the missing half
    // below instead of skipping the row forever.
    const hasItem = await exists(itemFile);
    const hasMaster = await exists(masterFile);
    if (hasItem && hasMaster) {
      skipped.push(`${where}: already imported — not overwriting`);
      continue;
    }
    // item.json present but master.png absent is only a resumable partial import if
    // WE wrote that item.json (it declares master.png). Anything else — e.g. a
    // pre-existing SVG placeholder — must not be silently half-overwritten.
    if (hasItem && !hasMaster) {
      let existing = null;
      try {
        existing = JSON.parse(readFileSync(itemFile, 'utf8'));
      } catch { /* corrupt/unreadable -> treated as a conflict below */ }
      if (existing?.image?.master !== 'master.png') {
        throw new Error(
          `already has an item.json (source: ${existing?.license?.source ?? 'unknown'}, master: ${existing?.image?.master ?? 'master.svg'}) — refusing to overwrite; delete content/items/${id}/ first to replace it with generated art`,
        );
      }
    }

    const categoryId = resolveCategory(cells[COL.category]);
    const subCategoryId = resolveSubcategory(cells[COL.subcategory], categoryId);
    const difficulty = resolveDifficulty(cells[COL.difficulty]);
    const weight = resolveWeight(cells[COL.weight]);
    const { regions, unvalidated: regionUnvalidated } = resolveRegions(cells[COL.region]);
    if (regionUnvalidated) warnings.push(`${where}: region "${asText(cells[COL.region])}" stored unvalidated (REGIONS vocabulary not configured yet — add it to import-sheet.mjs)`);
    const nb = asText(cells[COL.nameNb]);
    const promptRaw = cells[COL.prompt] == null ? '' : String(cells[COL.prompt]);
    const prompt = promptRaw.trim() ? promptRaw : null;
    if (!nb) warnings.push(`${where}: no Norwegian name (column A blank) — using English-only name "${deriveEnName(id)}"`);
    if (!prompt) warnings.push(`${where}: no prompt captured (column J empty) — license.prompt will be null`);

    const item = {
      id,
      schemaVersion: 1,
      categoryId,
      subCategoryId,
      difficulty,
      weight,
      regions,
      enabled: true,
      name: nb ? { en: deriveEnName(id), nb } : { en: deriveEnName(id) },
      image: { aspect: '1:1', format: 'webp', px: 512, master: 'master.png' },
      license: {
        source: AI_SOURCE,
        type: 'proprietary',
        author: null,
        attributionRequired: false,
        acquiredAt,
        url: null,
        prompt,
      },
    };

    if (!validate(item)) {
      throw new Error('generated item.json fails schema: ' + validate.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; '));
    }

    // Need the PNG only if master.png isn't already in place (a half-completed run).
    const png = join(DOWNLOADS, `${id}.png`);
    if (!hasMaster && !(await exists(png))) {
      throw new Error(
        hasItem
          ? `partial import: item.json exists but master.png missing, and ${id}.png not in ${DOWNLOADS}`
          : `marked generated but ${id}.png not found in ${DOWNLOADS}`,
      );
    }

    if (DRY_RUN) {
      imported.push(`${where}: would import → ${categoryId}/${subCategoryId ?? '—'} d${difficulty}  [dry-run]`);
      continue;
    }

    await mkdir(dir, { recursive: true });
    // Move the PNG BEFORE writing item.json, so item.json's existence always implies
    // master.png is present. An interrupt between the two then self-heals next run
    // (master.png present, item.json missing → the write below completes it).
    if (!hasMaster) await moveFile(png, masterFile);
    if (!hasItem) await writeFile(itemFile, JSON.stringify(item, null, 2) + '\n', 'utf8');
    imported.push(`${where}: imported → ${categoryId}/${subCategoryId ?? '—'} d${difficulty}`);
  } catch (e) {
    errors.push(`${where}: ${e.message}`);
  }
}

// --- report -----------------------------------------------------------------
const line = (arr) => arr.map((s) => '  - ' + s).join('\n');
console.log(`\nimport-sheet${DRY_RUN ? ' (dry-run)' : ''}`);
console.log(`  sheet:     ${SHEET}  (worksheet "${SHEET_NAME}")`);
console.log(`  downloads: ${DOWNLOADS}`);
if (imported.length) console.log(`\n✓ ${DRY_RUN ? 'would import' : 'imported'} ${imported.length}:\n${line(imported)}`);
if (skipped.length) console.log(`\n· skipped ${skipped.length}:\n${line(skipped)}`);
if (warnings.length) console.log(`\n⚠ warnings ${warnings.length}:\n${line(warnings)}`);
if (errors.length) console.log(`\n✗ ${errors.length} problem(s):\n${line(errors)}`);

const done = imported.filter((s) => !s.includes('[dry-run]'));
if (done.length) {
  const ids = done.map((s) => s.match(/\(([^)]+)\)/)[1]);
  console.log(`\nNext: tick "Added to project" (L=TRUE) in the sheet for: ${ids.join(', ')}`);
  console.log('Then run:  npm run content   (builds the WebP tiles + manifest)');
}
console.log('');
process.exit(errors.length ? 1 : 0);
