"""Emit genuine OTLP/HTTP gzip protobuf with the independent Python SDK."""
import logging
import os
import time
from opentelemetry.exporter.otlp.proto.http import Compression
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import BatchLogRecordProcessor
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.trace import Status, StatusCode, set_span_in_context
from opentelemetry._logs import SeverityNumber

logging.basicConfig(level=logging.WARNING)
endpoint = os.environ["TEST_ORIGIN"] + "/api/v1/"
start = int(time.time() // 60 - 120) * 60 * 10**9


def options(service, signal):
    return dict(endpoint=endpoint + signal, compression=Compression.Gzip,
                headers={"Authorization": "Bearer " + os.environ["TEST_" + service.upper()]})


def provider(service):
    resource = Resource.create({"service.name": service})
    logs = LoggerProvider(resource=resource)
    logs.add_log_record_processor(BatchLogRecordProcessor(
        OTLPLogExporter(**options(service, "logs")), max_export_batch_size=190))
    logger = logs.get_logger("orders")
    for n in range(190):
        logger.emit(timestamp=start + n * 30 * 10**9, severity_number=SeverityNumber.INFO,
                    body="request completed")
    logs.shutdown()
    traces = TracerProvider(resource=resource)
    traces.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(**options(service, "traces"))))
    return traces


db = provider("db")
app = provider("checkout")
for n in range(40):
    t = start + (190 + n) * 30 * 10**9
    parent = app.get_tracer("checkout").start_span("POST /orders", start_time=t)
    child = db.get_tracer("db").start_span("SELECT inventory", start_time=t + 1000000,
                                          context=set_span_in_context(parent))
    for span, elapsed in [(child, 2500), (parent, 2600)]:
        span.set_status(Status(StatusCode.ERROR, "connection timeout"))
        span.end(end_time=t + elapsed * 1000000)
db.shutdown()
app.shutdown()

reader = PeriodicExportingMetricReader(OTLPMetricExporter(**options("checkout", "metrics")))
meters = MeterProvider(metric_readers=[reader])
meters.get_meter("checkout").create_gauge("messaging.queue.depth").set(42)
meters.shutdown()
