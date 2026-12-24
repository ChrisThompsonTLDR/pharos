import dataclasses
import datetime
import os
import sys
import time

import psycopg
from dbos import DBOS, DBOSClient, DBOSConfig

URL = os.environ["DBOS_SYSTEM_DATABASE_URL"]
APP_NAME = os.environ["FIXTURE_APP_NAME"]
APP_VERSION = os.environ["FIXTURE_APP_VERSION"]
MODE = sys.argv[1]
UNSUPPORTED_VERSION = "unsupported-executor-version"
STEPS_IN_LONG_WORKFLOW = 5000
CHILDREN_IN_FAN_OUT = 300
LARGE_PAYLOAD_BYTES = 300 * 1024

config: DBOSConfig = {
    "name": APP_NAME,
    "system_database_url": URL,
    "application_version": APP_VERSION,
}
DBOS(config=config)


@dataclasses.dataclass
class Invoice:
    number: str
    issued: datetime.datetime
    tags: set
    amounts: tuple


@DBOS.step()
def validate(order: int) -> int:
    return order + 1


@DBOS.step()
def charge(order: int) -> int:
    return order * 2


@DBOS.step()
def ship(order: int) -> str:
    return f"shipped-{order}"


@DBOS.step()
def tick(n: int) -> int:
    return n


@DBOS.step()
def always_fails(order: int) -> int:
    raise RuntimeError(f"payment declined for order {order}")


@DBOS.step()
def crash_the_process() -> None:
    os._exit(17)


@DBOS.workflow()
def child_task(n: int) -> int:
    return tick(n)


@DBOS.workflow()
def process_order(order: int) -> dict:
    checked = validate(order)
    charged = charge(checked)
    DBOS.set_event("stage", "validated")
    DBOS.set_event("stage", "charged")
    DBOS.write_stream("audit", f"order {order} charged")
    DBOS.write_stream("audit", f"order {order} shipped")
    DBOS.close_stream("audit")
    return {"order": order, "charged": charged, "shipment": ship(order)}


@DBOS.workflow()
def fails_at_step(order: int) -> None:
    validate(order)
    always_fails(order)


@DBOS.workflow()
def parent_with_children(count: int) -> int:
    handles = [DBOS.start_workflow(child_task, i) for i in range(count)]
    return sum(h.get_result() for h in handles)


@DBOS.workflow()
def long_running_steps(count: int) -> int:
    total = 0
    for i in range(count):
        total += tick(i)
    return total


@DBOS.workflow()
def large_payload(blob: str) -> str:
    return blob


@DBOS.workflow()
def pickled_payload(invoice: Invoice) -> Invoice:
    return invoice


@DBOS.workflow()
def waits_for_message(topic: str) -> str:
    return str(DBOS.recv(topic, timeout_seconds=86400))


@DBOS.workflow()
def sleeps_for_a_day() -> str:
    DBOS.sleep(86400)
    return "awake"


@DBOS.workflow(max_recovery_attempts=1)
def crashes_the_process() -> None:
    validate(1)
    if MODE.startswith("seed-crash"):
        crash_the_process()


def ensure_counter_tables() -> None:
    with psycopg.connect(URL, autocommit=True) as conn:
        conn.execute(
            "create table if not exists public.fixture_step_runs "
            "(workflow_id text not null, step text not null, ran_at timestamptz not null default now())"
        )
        conn.execute(
            "create table if not exists public.fixture_release (workflow_id text primary key)"
        )


def count_run(step: str) -> None:
    with psycopg.connect(URL, autocommit=True) as conn:
        conn.execute(
            "insert into public.fixture_step_runs (workflow_id, step) values (%s, %s)",
            (DBOS.workflow_id, step),
        )


# DBOS.cancel_workflow refuses to cancel its own workflow since dbos 3.8.0; a client, like the app's, does not.
def cancel_through_client(workflow_id: str) -> None:
    client = DBOSClient(system_database_url=URL)
    try:
        client.cancel_workflow(workflow_id)
    finally:
        client.destroy()


def is_released(workflow_id: str) -> bool:
    with psycopg.connect(URL, autocommit=True) as conn:
        row = conn.execute(
            "select 1 from public.fixture_release where workflow_id = %s", (workflow_id,)
        ).fetchone()
    return row is not None


@DBOS.step()
def counted_a() -> str:
    count_run("counted_a")
    return "a"


@DBOS.step()
def counted_b() -> str:
    count_run("counted_b")
    return "b"


@DBOS.step()
def counted_c() -> str:
    count_run("counted_c")
    return "c"


@DBOS.workflow()
def counted_order(order: int, hold_after_b: bool) -> str:
    workflow_id = DBOS.workflow_id
    first = counted_a()
    second = counted_b()
    if hold_after_b and not is_released(workflow_id):
        cancel_through_client(workflow_id)
    third = counted_c()
    return f"{first}{second}{third}-{order}"


@DBOS.workflow()
def nightly_report(scheduled_at: datetime.datetime, context: object) -> str:
    return f"report for {scheduled_at.isoformat()}"


def register() -> None:
    ensure_counter_tables()
    DBOS.register_queue("py-orders", concurrency=4)
    DBOS.register_queue("py-bulk", worker_concurrency=8)
    DBOS.register_queue("py-reports", concurrency=1, limiter={"limit": 5, "period": 60})


def seed_crash_start() -> None:
    DBOS.launch()
    register()
    DBOS.start_workflow(crashes_the_process)
    time.sleep(60)
    raise SystemExit("the process should have crashed inside the step")


def seed_crash_recover() -> None:
    DBOS.launch()
    register()
    time.sleep(20)
    os._exit(0)


def seed() -> None:
    DBOS.launch()
    register()
    orders = DBOS.retrieve_queue("py-orders")
    bulk = DBOS.retrieve_queue("py-bulk")

    first = DBOS.start_workflow(process_order, 1)
    first.get_result()
    for n in range(2, 5):
        orders.enqueue(process_order, n).get_result()

    try:
        DBOS.start_workflow(fails_at_step, 7).get_result()
    except Exception:
        pass

    DBOS.start_workflow(parent_with_children, 5).get_result()
    forked = DBOS.fork_workflow(first.get_workflow_id(), 2)
    forked.get_result()

    DBOS.start_workflow(long_running_steps, STEPS_IN_LONG_WORKFLOW).get_result()
    DBOS.start_workflow(parent_with_children, CHILDREN_IN_FAN_OUT).get_result()
    bulk.enqueue(parent_with_children, 3).get_result()

    DBOS.start_workflow(large_payload, "x" * LARGE_PAYLOAD_BYTES).get_result()
    invoice = Invoice(
        "INV-1001",
        datetime.datetime(2026, 11, 1, 12, 30, tzinfo=datetime.timezone.utc),
        {"rush", "export"},
        (19.99, 5),
    )
    DBOS.start_workflow(pickled_payload, invoice).get_result()

    cancelled = DBOS.start_workflow(sleeps_for_a_day)
    time.sleep(1)
    DBOS.cancel_workflow(cancelled.get_workflow_id())

    waiting = DBOS.start_workflow(waits_for_message, "approval")
    DBOS.start_workflow(sleeps_for_a_day)
    DBOS.send(waiting.get_workflow_id(), "unread note", "ignored-topic")
    DBOS.start_workflow(waits_for_message, "never-sent")

    DBOS.create_schedule(
        schedule_name="orders-nightly-report",
        workflow_fn=nightly_report,
        schedule="0 3 * * *",
        context={"audience": "ops"},
    )

    client = DBOSClient(system_database_url=URL)
    client.enqueue(
        {
            "workflow_name": "process_order",
            "queue_name": "unserved",
            "app_version": UNSUPPORTED_VERSION,
        },
        50,
    )
    client.enqueue(
        {
            "workflow_name": "process_order",
            "queue_name": "py-orders",
            "delay_seconds": 86400,
        },
        51,
    )
    client.destroy()
    print("seeded", APP_NAME, flush=True)
    sys.stdout.flush()
    os._exit(0)


def serve() -> None:
    DBOS.launch()
    register()
    print("serving", APP_NAME, flush=True)
    while True:
        time.sleep(3600)


{
    "seed-crash-start": seed_crash_start,
    "seed-crash-recover": seed_crash_recover,
    "seed": seed,
    "serve": serve,
}[MODE]()
