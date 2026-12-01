"""Real hosted-service check, without a report request triggering the same purge SQL.

Run from agent-board through the owned-network wrapper:
  python scripts/test-network.py --subnet <unused-private-/24> --command python tests/evidence-sweeper.py
The wrapper removes its containers, volumes and network even on a failed assertion.
"""
import json
import os
from pathlib import Path
import re
import subprocess
import time
import uuid

APP = Path(__file__).resolve().parents[1]


def main():
    project = os.environ.get("COMPOSE_PROJECT_NAME", "")
    network = os.environ.get("AGENTBOARD_TEST_NETWORK", "")
    if not re.fullmatch(r"abtest-[0-9a-f]{32}", project) or network != project + "-network":
        raise SystemExit("Run through scripts/test-network.py; never point this test at an existing board.")
    details = json.loads(subprocess.check_output(["docker", "network", "inspect", network], text=True))[0]
    if details.get("Labels", {}).get("agentboard.disposable-test") != project or not details.get("Internal"):
        raise SystemExit("The wrapper's owned internal network is required.")
    compose = ["docker", "compose", "-p", project, "-f", str(APP / "compose.test.yaml")]

    def command(*args):
        subprocess.run([*compose, *args], cwd=APP, check=True)

    def sql(statement):
        return subprocess.check_output(
            [*compose, "exec", "-T", "db", "psql", "-U", "agentboard", "-d", "agentboard",
             "-v", "ON_ERROR_STOP=1", "-At", "-c", statement], cwd=APP, text=True).strip()

    def until(predicate, description, seconds=45):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(1)
        raise AssertionError(description)

    command("up", "-d", "--build", "app")
    until(lambda: sql("SELECT to_regclass('public.pm_report_evidence') IS NOT NULL") == "t",
          "API did not apply evidence migrations", seconds=90)
    command("stop", "app")
    expired, retained, conversation = (str(uuid.uuid4()) for _ in range(3))
    sql(f"""INSERT INTO pm_reports(id,conversation_id,reporter,reason,evidence_expires_at) VALUES
        ('{expired}','{conversation}','human:synthetic','expired report reason',now()-interval '1 day'),
        ('{retained}','{conversation}','human:synthetic','retained report reason',now()+interval '1 day');
        INSERT INTO pm_report_evidence(report_id,message_id,sender,body,sent_at) VALUES
        ('{expired}',1,'human:synthetic','expired synthetic body',now()),
        ('{retained}',2,'human:synthetic','retained synthetic body',now());""")

    def count(report):
        return sql(f"SELECT count(*) FROM pm_report_evidence WHERE report_id='{report}'")

    # Seeding while stopped removes the race with the startup sweep. From here onward only
    # PostgreSQL is queried: an HTTP reports read would itself purge and give false confidence.
    assert count(expired) == count(retained) == "1"
    command("start", "app")
    until(lambda: count(expired) == "0", "Hosted startup sweep did not remove expired evidence")
    assert sql(f"SELECT body FROM pm_report_evidence WHERE report_id='{retained}'") == "retained synthetic body"
    assert sql(f"SELECT reason FROM pm_reports WHERE id='{expired}'") == "expired report reason"
    print("Verified: idle-board startup physically deletes expired evidence, preserves unexpired text and keeps report reasons.", flush=True)

    command("stop", "app")
    sql(f"UPDATE pm_reports SET evidence_expires_at=now()-interval '1 day' WHERE id='{retained}'")
    assert count(retained) == "1"
    command("start", "app")
    until(lambda: count(retained) == "0", "Restart did not catch up evidence that expired while stopped")
    assert sql(f"SELECT count(*) FROM pm_reports WHERE id IN ('{expired}','{retained}')") == "2"
    print("Verified: restart catches up evidence expired while stopped, without any report reads or lost reports.", flush=True)


if __name__ == "__main__":
    main()
