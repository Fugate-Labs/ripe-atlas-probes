import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path

import boto3
from botocore.stub import ANY, Stubber

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "lambda" / "ripe_atlas_capacity"))
import capacity as c  # noqa: E402

NOW = datetime(2026, 12, 24, 12, 0, tzinfo=UTC)
KW = {"region_name": "us-east-2", "aws_access_key_id": "x", "aws_secret_access_key": "x"}
SPOT_FAIL = ("Could not launch Spot Instances. InsufficientInstanceCapacity - "
             "There is no Spot capacity available")


def ago(minutes):
    return NOW - timedelta(minutes=minutes)


def act(code, minutes, msg=""):
    return {"StatusCode": code, "StartTime": ago(minutes), "StatusMessage": msg}


# ---- spot_outage_since -----------------------------------------------------------

def test_outage_starts_at_the_oldest_consecutive_capacity_failure():
    acts = [act("Failed", 2, SPOT_FAIL), act("Failed", 9, SPOT_FAIL), act("Failed", 20, SPOT_FAIL),
            act("Successful", 60)]
    assert c.spot_outage_since(acts) == ago(20)


def test_a_success_ends_the_outage():
    assert c.spot_outage_since([act("Successful", 1), act("Failed", 30, SPOT_FAIL)]) is None


def test_non_capacity_failure_is_not_an_outage():
    # A broken template or policy would fail On-Demand too: never fall back for it.
    acts = [act("Failed", 2, "You are not authorized to use launch template"), act("Failed", 30, SPOT_FAIL)]
    assert c.spot_outage_since(acts) is None


def test_in_progress_activities_are_skipped():
    assert c.spot_outage_since([act("InProgress", 0), act("Failed", 20, SPOT_FAIL)]) == ago(20)


# ---- decide ----------------------------------------------------------------------

def node(lifecycle=None, minutes=60, state="InService"):
    return {"id": "i-1", "state": state, "lifecycle": lifecycle, "launched": ago(minutes)}


def test_spot_node_running_does_nothing():
    assert c.decide(0, [node("spot")], None, None, NOW) == ("none", None)


def test_short_outage_waits_for_spot():
    assert c.decide(0, [], ago(5), None, NOW) == ("none", None)


def test_long_outage_falls_back_to_on_demand():
    assert c.decide(0, [], ago(16), None, NOW) == ("to_ondemand", None)


def test_on_demand_stays_until_minimum_time():
    assert c.decide(1, [node(minutes=10)], None, 10, NOW) == ("none", None)


def test_on_demand_stays_while_spot_score_is_low():
    assert c.decide(1, [node()], None, 3, NOW) == ("none", None)


def test_on_demand_returns_to_spot_when_score_is_good():
    assert c.decide(1, [node()], None, 8, NOW) == ("to_spot", "i-1")


def test_on_demand_mode_waits_while_node_is_launching():
    assert c.decide(1, [node(state="Pending")], None, 9, NOW) == ("none", None)


# ---- handler (stubbed AWS) ---------------------------------------------------------

def clients():
    asg, ec2 = boto3.client("autoscaling", **KW), boto3.client("ec2", **KW)
    return asg, Stubber(asg), ec2, Stubber(ec2)


def group(base, instances=()):
    return {"AutoScalingGroups": [{
        "AutoScalingGroupName": c.ASG_NAME, "MinSize": 1, "MaxSize": 1, "DesiredCapacity": 1,
        "DefaultCooldown": 300, "AvailabilityZones": ["us-east-2a"], "HealthCheckType": "EC2",
        "CreatedTime": ago(999),
        "MixedInstancesPolicy": {"InstancesDistribution": {"OnDemandBaseCapacity": base}},
        "Instances": [{"InstanceId": i, "LifecycleState": "InService", "AvailabilityZone": "us-east-2a",
                       "HealthStatus": "Healthy", "ProtectedFromScaleIn": False} for i in instances],
    }]}


def test_handler_falls_back_after_a_long_spot_outage():
    asg, sa, ec2, se = clients()
    sa.add_response("describe_auto_scaling_groups", group(0))
    sa.add_response("describe_scaling_activities", {"Activities": [
        {"ActivityId": "a", "AutoScalingGroupName": c.ASG_NAME, "Cause": "x", "StartTime": ago(20),
         "StatusCode": "Failed", "StatusMessage": SPOT_FAIL, "Progress": 100}]})
    sa.add_response("update_auto_scaling_group", {}, {
        "AutoScalingGroupName": c.ASG_NAME,
        "MixedInstancesPolicy": {"InstancesDistribution": {"OnDemandBaseCapacity": 1}}})
    with sa, se:
        assert c.handler({}, None, asg=asg, ec2=ec2, now=NOW) == {"action": "to_ondemand"}
    sa.assert_no_pending_responses()


def test_handler_returns_to_spot_and_replaces_the_on_demand_node():
    asg, sa, ec2, se = clients()
    sa.add_response("describe_auto_scaling_groups", group(1, ["i-od"]))
    se.add_response("describe_instances", {"Reservations": [{"Instances": [
        {"InstanceId": "i-od", "LaunchTime": ago(45)}]}]}, {"InstanceIds": ["i-od"]})
    se.add_response("get_spot_placement_scores", {"SpotPlacementScores": [{"Score": 4}, {"Score": 9}]}, {
        "InstanceTypes": ANY, "TargetCapacity": 1, "TargetCapacityUnitType": "units",
        "SingleAvailabilityZone": True, "RegionNames": ["us-east-2"]})
    sa.add_response("update_auto_scaling_group", {}, {
        "AutoScalingGroupName": c.ASG_NAME,
        "MixedInstancesPolicy": {"InstancesDistribution": {"OnDemandBaseCapacity": 0}}})
    sa.add_response("terminate_instance_in_auto_scaling_group", {},
                    {"InstanceId": "i-od", "ShouldDecrementDesiredCapacity": False})
    with sa, se:
        assert c.handler({}, None, asg=asg, ec2=ec2, now=NOW) == {"action": "to_spot"}
    sa.assert_no_pending_responses()
    se.assert_no_pending_responses()


def test_permission_check_reapplies_the_current_mode_only():
    asg, sa, ec2, se = clients()
    sa.add_response("describe_auto_scaling_groups", group(1, ["i-od"]))
    sa.add_response("update_auto_scaling_group", {}, {
        "AutoScalingGroupName": c.ASG_NAME,
        "MixedInstancesPolicy": {"InstancesDistribution": {"OnDemandBaseCapacity": 1}}})
    with sa, se:
        assert c.handler({"check_permissions": True}, None, asg=asg, ec2=ec2, now=NOW) == {
            "action": "permissions_ok"}
    sa.assert_no_pending_responses()


def test_handler_with_healthy_spot_node_makes_no_changes():
    asg, sa, ec2, se = clients()
    sa.add_response("describe_auto_scaling_groups", group(0, ["i-spot"]))
    se.add_response("describe_instances", {"Reservations": [{"Instances": [
        {"InstanceId": "i-spot", "LaunchTime": ago(300), "InstanceLifecycle": "spot"}]}]})
    with sa, se:
        assert c.handler({}, None, asg=asg, ec2=ec2, now=NOW) == {"action": "none"}
