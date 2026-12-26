"""Spot first, On-Demand only while Spot is gone, back to Spot when it returns.

Runs every few minutes and on every failed launch of the probe's Auto Scaling
group. Stateless: the mode is the group's OnDemandBaseCapacity (0 = Spot, 1 =
On-Demand), so a missed or doubled run changes nothing.

  Spot mode       no node, and only Spot-capacity launch failures for
                  FALLBACK_AFTER_MIN  ->  OnDemandBaseCapacity = 1
  On-Demand mode  node has run ONDEMAND_MIN_MIN and the Spot placement score
                  is >= SCORE_THRESHOLD  ->  OnDemandBaseCapacity = 0, then
                  terminate the On-Demand node (the group stops the old node
                  before launching, so one probe identity runs at a time)

If Spot then fails again, the first rule moves it back to On-Demand.
"""

import json
import os
from datetime import UTC, datetime, timedelta

import boto3

ASG_NAME = os.environ.get("ASG_NAME", "ripe-atlas-probe")
INSTANCE_TYPES = [t for t in os.environ.get("INSTANCE_TYPES", "").split(",") if t]
FALLBACK_AFTER = timedelta(minutes=int(os.environ.get("FALLBACK_AFTER_MIN", "15")))
ONDEMAND_MIN = timedelta(minutes=int(os.environ.get("ONDEMAND_MIN_MIN", "30")))
SCORE_THRESHOLD = int(os.environ.get("SCORE_THRESHOLD", "7"))

# Launch failures that mean "no Spot capacity", not a broken template or policy.
CAPACITY_ERRORS = (
    "InsufficientInstanceCapacity",
    "no Spot capacity",
    "capacity-not-available",
    "MaxSpotInstanceCountExceeded",
    "SpotMaxPriceTooLow",
)
LIVE_STATES = {"Pending", "Pending:Wait", "Pending:Proceed", "InService"}


def log(action: str, **fields) -> None:
    print(json.dumps({"asg": ASG_NAME, "action": action, **fields}, default=str))


def spot_outage_since(activities: list[dict]) -> datetime | None:
    """Start of the current run of Spot-capacity failures (newest first), or None.

    Any successful launch, or a failure for another reason, ends the run: the
    fallback is only for capacity, never for a config error On-Demand would hit too.
    """
    start = None
    for a in activities:
        if a.get("StatusCode") == "Successful":
            break
        if a.get("StatusCode") != "Failed":
            continue
        if not any(e in a.get("StatusMessage", "") for e in CAPACITY_ERRORS):
            break
        start = a["StartTime"]
    return start


def decide(on_demand_base: int, live: list[dict], outage_since: datetime | None,
           spot_score: int | None, now: datetime) -> tuple[str, str | None]:
    """Returns (action, instance_id). Actions: none, to_ondemand, to_spot."""
    if on_demand_base == 0:
        if not live and outage_since and now - outage_since >= FALLBACK_AFTER:
            return "to_ondemand", None
        return "none", None
    on_demand = [i for i in live if i.get("lifecycle") != "spot" and i["state"] == "InService"]
    if not on_demand:
        return "none", None  # still launching, or a Spot node already
    node = on_demand[0]
    if now - node["launched"] < ONDEMAND_MIN:
        return "none", None
    if spot_score is not None and spot_score >= SCORE_THRESHOLD:
        return "to_spot", node["id"]
    return "none", None


def best_spot_score(ec2, region: str) -> int | None:
    resp = ec2.get_spot_placement_scores(
        InstanceTypes=INSTANCE_TYPES, TargetCapacity=1, TargetCapacityUnitType="units",
        SingleAvailabilityZone=True, RegionNames=[region])
    scores = [s["Score"] for s in resp.get("SpotPlacementScores", [])]
    return max(scores) if scores else None


def set_on_demand_base(asg, value: int) -> None:
    asg.update_auto_scaling_group(
        AutoScalingGroupName=ASG_NAME,
        MixedInstancesPolicy={"InstancesDistribution": {"OnDemandBaseCapacity": value}})


def handler(event, _context, asg=None, ec2=None, now=None):
    asg = asg or boto3.client("autoscaling")
    ec2 = ec2 or boto3.client("ec2")
    now = now or datetime.now(UTC)

    group = asg.describe_auto_scaling_groups(AutoScalingGroupNames=[ASG_NAME])["AutoScalingGroups"][0]
    base = group["MixedInstancesPolicy"]["InstancesDistribution"].get("OnDemandBaseCapacity", 0)

    if event.get("check_permissions"):
        # Re-apply the current mode (no change): proves the role can switch modes
        # (UpdateAutoScalingGroup's launch-template checks) without waiting for an outage.
        set_on_demand_base(asg, base)
        log("permissions_ok", mode="ondemand" if base else "spot")
        return {"action": "permissions_ok"}
    ids = [i["InstanceId"] for i in group["Instances"] if i["LifecycleState"] in LIVE_STATES]
    states = {i["InstanceId"]: i["LifecycleState"] for i in group["Instances"]}

    live = []
    if ids:
        for r in ec2.describe_instances(InstanceIds=ids)["Reservations"]:
            for i in r["Instances"]:
                live.append({"id": i["InstanceId"], "state": states[i["InstanceId"]],
                             "lifecycle": i.get("InstanceLifecycle"), "launched": i["LaunchTime"]})

    outage_since = None
    if base == 0 and not live:
        acts = asg.describe_scaling_activities(AutoScalingGroupName=ASG_NAME, MaxRecords=20)["Activities"]
        outage_since = spot_outage_since(acts)

    score = None
    if base >= 1 and any(i["state"] == "InService" and now - i["launched"] >= ONDEMAND_MIN for i in live):
        score = best_spot_score(ec2, ec2.meta.region_name)

    action, instance_id = decide(base, live, outage_since, score, now)
    log(action, mode="ondemand" if base else "spot", live=[i["id"] for i in live],
        outage_since=outage_since, spot_score=score)
    if action == "to_ondemand":
        set_on_demand_base(asg, 1)
    elif action == "to_spot":
        set_on_demand_base(asg, 0)
        asg.terminate_instance_in_auto_scaling_group(
            InstanceId=instance_id, ShouldDecrementDesiredCapacity=False)
    return {"action": action}
