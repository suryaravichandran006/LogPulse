#!/usr/bin/env node
/**
 * Reproducible acquisition and integrity verification script for authentic LogHub datasets
 * (HDFS, BGL, OpenStack) from logpai/loghub, logpai/loglizer, and Zenodo (Record 8196385).
 *
 * Usage:
 *   node scripts/fetch-loghub.mjs --verify   # Verify bundled datasets & checksums offline
 *   node scripts/fetch-loghub.mjs --write-manifest
 *   node scripts/fetch-loghub.mjs --fetch    # Re-fetch from upstream GitHub/Zenodo sources
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA_DIR = path.join(ROOT, "data", "loghub");
const MANIFEST_PATH = path.join(DATA_DIR, "manifest.json");

const SOURCES = {
  "HDFS_2k.log": {
    url: "https://api.github.com/repos/logpai/loghub/contents/HDFS/HDFS_2k.log",
    headers: { Accept: "application/vnd.github.raw" },
    source: "logpai/loghub (HDFS/HDFS_2k.log)",
    license: "MIT",
  },
  "HDFS_2k_anomaly_label.csv": {
    url: "https://api.github.com/repos/logpai/loglizer/git/blobs/9a2f9e8241854967659381b3d78545b6aaab4fd4",
    headers: { Accept: "application/vnd.github.raw" },
    source: "logpai/loglizer (data/HDFS/anomaly_label.csv filtered to HDFS_2k blocks)",
    license: "MIT",
  },
  "BGL_2k.log": {
    url: "https://api.github.com/repos/logpai/loghub/contents/BGL/BGL_2k.log",
    headers: { Accept: "application/vnd.github.raw" },
    source: "logpai/loghub (BGL/BGL_2k.log)",
    license: "MIT",
  },
  "BGL_2005-06-08.log": {
    url: "https://zenodo.org/records/8196385/files/BGL.zip?download=1",
    headers: {},
    source: "Zenodo 8196385 BGL.zip (contiguous UTC day 2005.06.08 extracted from BGL.log)",
    license: "Public Research Dataset (Oliner & Stearley 2007)",
  },
  "OpenStack_2k.log": {
    url: "https://api.github.com/repos/logpai/loghub/contents/OpenStack/OpenStack_2k.log",
    headers: { Accept: "application/vnd.github.raw" },
    source: "logpai/loghub (OpenStack/OpenStack_2k.log)",
    license: "MIT",
  },
  "OpenStack_abnormal.log": {
    url: "https://zenodo.org/records/8196385/files/OpenStack.tar.gz?download=1",
    headers: {},
    source: "Zenodo 8196385 OpenStack.tar.gz (openstack_abnormal.log)",
    license: "Public Research Dataset (Du et al. 2017)",
  },
  "OpenStack_anomaly_labels.txt": {
    url: "https://zenodo.org/records/8196385/files/OpenStack.tar.gz?download=1",
    headers: {},
    source: "Zenodo 8196385 OpenStack.tar.gz (anomaly_labels.txt)",
    license: "Public Research Dataset (Du et al. 2017)",
  },
};

function sha256File(fp) {
  return crypto.createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
}

function lineCount(fp) {
  const buf = fs.readFileSync(fp, "utf8");
  return buf.split(/\r?\n/).filter(Boolean).length;
}

const mode = process.argv[2] ?? "--verify";

if (mode === "--write-manifest") {
  const files = {};
  for (const [name, meta] of Object.entries(SOURCES)) {
    const fp = path.join(DATA_DIR, name);
    if (!fs.existsSync(fp)) throw new Error(`Missing dataset file: ${fp}`);
    files[name] = {
      sha256: sha256File(fp),
      bytes: fs.statSync(fp).size,
      lines: lineCount(fp),
      ...meta,
    };
  }
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify({ generatedAt: new Date().toISOString(), files }, null, 2) + "\n");
  console.log(`Wrote manifest for ${Object.keys(files).length} authentic LogHub files to ${MANIFEST_PATH}`);
  process.exit(0);
}

if (mode === "--verify") {
  if (!fs.existsSync(MANIFEST_PATH)) throw new Error(`Manifest missing: ${MANIFEST_PATH}`);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  for (const [name, expected] of Object.entries(manifest.files)) {
    const fp = path.join(DATA_DIR, name);
    if (!fs.existsSync(fp)) throw new Error(`Missing dataset file: ${fp}`);
    const actual = sha256File(fp);
    if (actual !== expected.sha256) {
      throw new Error(`Checksum mismatch for ${name}: expected ${expected.sha256}, got ${actual}`);
    }
    console.log(`OK ${name} (${expected.lines} lines, sha256=${actual.slice(0, 12)}...)`);
  }
  process.exit(0);
}

if (mode === "--fetch") {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const name of ["HDFS_2k.log", "BGL_2k.log", "OpenStack_2k.log"]) {
    const meta = SOURCES[name];
    const res = await fetch(meta.url, { headers: meta.headers });
    if (!res.ok) throw new Error(`Failed fetching ${name}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(path.join(DATA_DIR, name), buf);
    console.log(`Fetched ${name} (${buf.length} bytes)`);
  }
  console.log("For HDFS_2k_anomaly_label.csv, BGL_2005-06-08.log, and OpenStack_abnormal.log, extract from Zenodo 8196385 / loglizer and run --verify.");
  process.exit(0);
}

console.error("Unknown option. Use --verify | --write-manifest | --fetch");
process.exit(1);
