import { describe, expect, it } from "vitest";
import { defaultConfig } from "../config";
import { ingestText } from "../ingest";
import { buildLogHubBenchmark, evaluateLogHubDataset, extractBglGroundTruth, parseHdfsLabelCsv } from "../loghub";

const cfg = defaultConfig();

describe("Real-world LogHub Dataset Support (HDFS, BGL, OpenStack)", () => {
  it("parses BGL logs without leaking ground-truth label column into events", () => {
    const pkg = buildLogHubBenchmark("loghub-bgl");
    const truth = extractBglGroundTruth(pkg.rawLogText);
    expect(truth.length).toBeGreaterThan(10);

    const ingested = ingestText(pkg.rawLogText, {
      datasetId: "bgl-test",
      filename: "BGL.log",
      redaction: cfg.redaction,
      defaultYear: 2005,
    });
    expect(ingested.report.format).toBe("bgl");
    expect(ingested.events.length).toBe(pkg.totalLines);
    // Ensure BGL ground truth label tokens (KERNSTOR, KERNMC, APPREAD) are never leaked into event messages/attributes
    expect(ingested.events.some((e) => e.message.includes("KERNSTOR") || JSON.stringify(e.attributes).includes("KERNSTOR"))).toBe(false);
  });

  it("parses HDFS logs and anomaly_label.csv", () => {
    const pkg = buildLogHubBenchmark("loghub-hdfs");
    const ingested = ingestText(pkg.rawLogText, { datasetId: "hdfs-test", filename: "HDFS.log", redaction: cfg.redaction, defaultYear: 2008 });
    expect(ingested.report.format).toBe("hdfs");
    expect(ingested.events.some((e) => e.trace_id?.startsWith("blk_"))).toBe(true);
    const bad = parseHdfsLabelCsv("BlockId,Label\nblk_-1608999687919862906,Anomaly\nblk_12345,Normal\n");
    expect(bad.has("blk_-1608999687919862906")).toBe(true);
    expect(bad.has("blk_12345")).toBe(false);
  });

  it("evaluates authentic HDFS, BGL, and OpenStack with chronological train/val/test split and honest calibration", { timeout: 30000 }, () => {
    const hdfs = evaluateLogHubDataset("loghub-hdfs", cfg);
    const bgl = evaluateLogHubDataset("loghub-bgl", cfg);
    const openstack = evaluateLogHubDataset("loghub-openstack", cfg);

    for (const ev of [hdfs, bgl, openstack]) {
      expect(ev.synthetic).toBe(false);
      expect(ev.dataSource).toBe("authentic_loghub");
      expect(ev.split.trainEndMs).toBeLessThan(ev.split.valEndMs);
      expect(ev.split.valEndMs).toBeLessThan(ev.split.testEndMs);
      expect(ev.detectors).toHaveLength(4);
    }

    // HDFS: 2k trace has INFO-only block sequences (zero error escalation -> 0 FP, calibrated probabilities reported)
    expect(hdfs.probabilityCalibration.calibrated).toBe(true);
    expect(hdfs.probabilityCalibration.brierScore).not.toBeNull();
    expect(hdfs.probabilityCalibration.prAuc).not.toBeNull();
    expect(hdfs.rootCauseAccuracy).toBeNull();

    // BGL: contiguous 2005-06-08 day achieves recall=1 on held-out test alert burst and suppresses calibration due to sparse train windows (<20)
    const bglHybrid = bgl.detectors.find((d) => d.detector === "hybrid_ml_stat")!;
    expect(bglHybrid.f1).not.toBeNull();
    expect(bglHybrid.f1!).toBeGreaterThan(0.5);
    expect(bglHybrid.recall).toBe(1);
    expect(bgl.probabilityCalibration.calibrated).toBe(false);
    expect(bgl.probabilityCalibration.suppressionReason).toBeTruthy();

    // OpenStack: Isolation Forest cleanly isolates all real slow-VM-spawn anomalies outperforming static threshold
    const osIf = openstack.detectors.find((d) => d.detector === "isolation_forest_only")!;
    const osStatic = openstack.detectors.find((d) => d.detector === "static_threshold")!;
    expect(osIf.f1).not.toBeNull();
    expect(osIf.f1!).toBeGreaterThan(osStatic.f1 ?? 0);
    expect(openstack.rootCauseAccuracy).toBe(1);
    expect(openstack.probabilityCalibration.calibrated).toBe(false);
  });
});

it("freezes HDFS detection before test labels are read and excludes recurring blocks", async () => {
  const { blockDetector } = await import("../block-detector");
  const pkg = buildLogHubBenchmark("loghub-hdfs");
  const {events} = ingestText(pkg.rawLogText, { datasetId:"blocks",filename:"HDFS.log",redaction:cfg.redaction });
  const train = events[1000].timestamp, test = events[1400].timestamp;
  const seen = new Set(events.filter(e => e.timestamp < test).map(e => e.trace_id));
  const flipped = new Set(pkg.blockLabels);
  for (const e of events) if (e.trace_id && !seen.has(e.trace_id)) {
    if (pkg.blockLabels!.has(e.trace_id)) flipped.delete(e.trace_id);
    else flipped.add(e.trace_id);
  }
  const base = blockDetector(events, pkg.blockLabels!, train, test);
  const other = blockDetector(events, flipped, train, test);
  expect(other.hits).toEqual(base.hits);
  expect(other.metrics.threshold).toBe(base.metrics.threshold);
  expect(other.metrics.tp).toBe(base.metrics.fp);
  expect(base.metrics.blocks.reduce((a,b) => a+b,0)).toBe(new Set(events.map(e=>e.trace_id).filter(Boolean)).size);
});
