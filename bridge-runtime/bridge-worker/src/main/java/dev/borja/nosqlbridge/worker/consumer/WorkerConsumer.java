package dev.borja.nosqlbridge.worker.consumer;

import java.util.Optional;
import java.util.Map;
import java.util.function.Consumer;
import java.util.function.LongConsumer;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;
import org.slf4j.event.Level;

import dev.borja.nosqlbridge.worker.execution.WorkUnitExecutor;
import dev.borja.nosqlbridge.common.queue.WorkQueue;
import dev.borja.nosqlbridge.common.queue.WorkQueue.Delivery;
import dev.borja.nosqlbridge.common.work.WorkUnitMessage;
import dev.borja.nosqlbridge.common.work.ExecutionEvents;
import dev.borja.nosqlbridge.worker.execution.WorkUnitResult;
import dev.borja.nosqlbridge.common.logging.SafeLogException;

public class WorkerConsumer {

    private static final Logger LOGGER = LoggerFactory.getLogger(WorkerConsumer.class);
    private static final Logger ACK_LOGGER = LoggerFactory.getLogger("dev.borja.nosqlbridge.worker.acknowledgement");

    private final WorkQueue workQueue;
    private final WorkUnitExecutor workUnitExecutor;
    private final int mongoReadMaxRetries;
    private final LongConsumer waitBeforeRetry;
    private volatile boolean stopping;

    public WorkerConsumer(WorkQueue workQueue, WorkUnitExecutor workUnitExecutor) {
        this(workQueue, workUnitExecutor, 3);
    }

    public WorkerConsumer(WorkQueue workQueue, WorkUnitExecutor workUnitExecutor, int mongoReadMaxRetries) {
        this(workQueue, workUnitExecutor, mongoReadMaxRetries, WorkerConsumer::sleepBeforeRetry);
    }

    WorkerConsumer(WorkQueue workQueue, WorkUnitExecutor workUnitExecutor, int mongoReadMaxRetries,
            LongConsumer waitBeforeRetry) {
        if (workQueue == null) {
            throw new IllegalArgumentException("Work queue must not be null.");
        }
        if (workUnitExecutor == null) {
            throw new IllegalArgumentException("Work unit executor must not be null.");
        }
        if (mongoReadMaxRetries < 0 || mongoReadMaxRetries > 10) {
            throw new IllegalArgumentException("MongoDB read retries must be between 0 and 10.");
        }
        this.workQueue = workQueue;
        this.workUnitExecutor = workUnitExecutor;
        this.mongoReadMaxRetries = mongoReadMaxRetries;
        this.waitBeforeRetry = waitBeforeRetry;
        LOGGER.atInfo().addKeyValue("eventName", "WORKER_ACK_LOGGING_READY")
                .log("BRIDGE_WORKUNIT_ACK_LOGGING_READY schemaVersion=2");
    }

    public Optional<WorkUnitResult> processOne() {
        return processOne(failure -> logFailure(failure, Level.ERROR, true));
    }

    // The scheduler observes a failure while its correlation context is still present.
    Optional<WorkUnitResult> processOne(Consumer<RuntimeException> failureHandler) {
        if (stopping) {
            return Optional.empty();
        }
        Map<String, String> previousContext = MDC.getCopyOfContextMap();
        long started = System.nanoTime();
        try {
            for (String key : new String[] {"migrationId", "workUnitId", "sourceField", "targetField", "transformation",
                    "recordsReadSoFar", "recordsWrittenConfirmedSoFar", "sourceTechnology", "targetTechnology",
                    "failureReason", "retryCount", "unprocessedItems", "failureDisposition",
                    "consecutiveFailures", "nextDelayMs", "failureDurationMs", "decisionReason"}) MDC.remove(key);
            MDC.put("workerId", System.getenv().getOrDefault("HOSTNAME", "local"));
            MDC.put("phase", "interruption_check");
            checkInterrupted();
            MDC.put("phase", "receive");
            Optional<Delivery> received = workQueue.receive();
            if (received.isEmpty() || stopping) return Optional.empty();
            MDC.put("phase", "interruption_check");
            checkInterrupted();
            Delivery delivery = received.orElseThrow();
            WorkUnitMessage message = delivery.message();
            var migrationId = message.workUnit().migrationId().value();
            long workUnitId = message.workUnit().workUnitId().value();
            MDC.put("migrationId", migrationId.toString());
            MDC.put("workUnitId", Long.toString(workUnitId));
            if (message.plan().source() != null) MDC.put("sourceTechnology", message.plan().source().technology());
            if (message.plan().target() != null) MDC.put("targetTechnology", message.plan().target().technology());
            MDC.put("phase", "execute");
            // Keep the existing duration definition: execution plus ACK, excluding receive.
            started = System.nanoTime();
            LOGGER.atDebug().addKeyValue("eventName", "WORKUNIT_STARTED")
                    .log("WORKUNIT_STARTED migrationId={} workUnitId={}", migrationId, workUnitId);
            ExecutionEvents.emit("PROCESSING", migrationId.toString(), Map.of("workUnitId", workUnitId));
            WorkUnitResult result;
            WorkQueue.Lease lease = workQueue.maintainVisibility(delivery);
            try (lease) {
                result = executeWithMongoReadRetries(message, lease);
            }
            // Renewal is now stopped and any in-flight failure is visible;
            // no background renewal can race with this check or the ACK.
            if (lease != null) lease.check();
            MDC.put("phase", "interruption_check");
            checkInterrupted();
            MDC.put("phase", "acknowledge");
            workQueue.acknowledge(delivery);
            ExecutionEvents.emit("ACKNOWLEDGED", migrationId.toString(), Map.of("workUnitId", workUnitId,
                    "recordsRead", result.recordsRead(), "recordsWritten", result.recordsWritten()));
            long durationMs = (System.nanoTime() - started) / 1_000_000;
            ACK_LOGGER.atInfo().addKeyValue("eventName", "WORKUNIT_ACKNOWLEDGED")
                    .addKeyValue("recordsRead", result.recordsRead()).addKeyValue("recordsWritten", result.recordsWritten())
                    .addKeyValue("durationMs", durationMs)
                    .log("BRIDGE_WORKUNIT_ACKNOWLEDGED migrationId={} workUnitId={} recordsRead={} recordsWritten={} durationMs={}",
                            migrationId, workUnitId, result.recordsRead(), result.recordsWritten(), durationMs);
            return Optional.of(result);
        } catch (RuntimeException failure) {
            MDC.put("failureDurationMs", Long.toString((System.nanoTime() - started) / 1_000_000));
            failureHandler.accept(failure);
            throw failure;
        } finally {
            if (previousContext == null) MDC.clear();
            else MDC.setContextMap(previousContext);
        }
    }

    private WorkUnitResult executeWithMongoReadRetries(WorkUnitMessage message, WorkQueue.Lease lease) {
        long backoffMs = 1000;
        for (int retries = 0; ; retries++) {
            if (lease != null) lease.check();
            try {
                return workUnitExecutor.execute(message.workUnit(), message.plan());
            } catch (RuntimeException failure) {
                String phase = MDC.get("phase");
                boolean mongoRead = "mongodb".equals(MDC.get("sourceTechnology"))
                        && ("source_open".equals(phase) || "source_read".equals(phase));
                if (!mongoRead || stopping || Thread.currentThread().isInterrupted()
                        || WorkerFailureClassifier.classify(failure) != WorkerFailureClassifier.Kind.TRANSIENT) {
                    throw failure;
                }
                if (retries == mongoReadMaxRetries) {
                    LOGGER.warn("MONGODB_READ_RETRIES_EXHAUSTED migrationId={} workUnitId={} phase={} retries={}",
                            MDC.get("migrationId"), MDC.get("workUnitId"), phase, retries);
                    throw failure;
                }

                LOGGER.warn("MONGODB_READ_RETRY migrationId={} workUnitId={} phase={} retry={} maxRetries={} delayMs={} errorType={}",
                        MDC.get("migrationId"), MDC.get("workUnitId"), phase, retries + 1, mongoReadMaxRetries,
                        backoffMs, failure.getClass().getName());
                waitBeforeRetry.accept(backoffMs);
                checkInterrupted();
                if (stopping) throw failure;
                backoffMs = Math.min(8000, backoffMs * 2);

                // A failed cursor cannot be resumed. Replay the range under the same SQS lease.
                MDC.remove("recordsReadSoFar");
                MDC.remove("recordsWrittenConfirmedSoFar");
                MDC.put("phase", "execute");
            }
        }
    }

    private static void sleepBeforeRetry(long delayMs) {
        try {
            Thread.sleep(delayMs);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("MongoDB read retry interrupted.", interrupted);
        }
    }

    void logFailure(RuntimeException failure, Level level, boolean includeStack) {
        String marker = MDC.get("workUnitId") == null ? "BRIDGE_WORKER_ITERATION_FAILED" : "BRIDGE_WORKUNIT_FAILED";
        var event = LOGGER.atLevel(level)
                .addKeyValue("eventName", MDC.get("workUnitId") == null ? "WORKER_ITERATION_FAILED" : "WORKUNIT_FAILED")
                .addKeyValue("errorType", failure.getClass().getName());
        String duration = MDC.get("failureDurationMs");
        MDC.remove("failureDurationMs");
        if (duration != null) event.addKeyValue("durationMs", Long.parseLong(duration));
        if (includeStack) event.setCause(SafeLogException.snapshot(failure));
        event.log("{} migrationId={} workUnitId={} phase={} errorType={} sourceField={} targetField={} transformation={} failureReason={} retryCount={} unprocessedItems={} failureDisposition={} decisionReason={} consecutiveFailures={} nextDelayMs={}",
                marker, MDC.get("migrationId"), MDC.get("workUnitId"), MDC.get("phase"), failure.getClass().getName(),
                MDC.get("sourceField"), MDC.get("targetField"), MDC.get("transformation"), MDC.get("failureReason"),
                MDC.get("retryCount"), MDC.get("unprocessedItems"), MDC.get("failureDisposition"), MDC.get("decisionReason"),
                MDC.get("consecutiveFailures"), MDC.get("nextDelayMs"));
    }

    public void stopReceiving() {
        stopping = true;
    }

    private void checkInterrupted() {
        if (Thread.currentThread().isInterrupted()) {
            throw new IllegalStateException("Worker processing interrupted.");
        }
    }
}
