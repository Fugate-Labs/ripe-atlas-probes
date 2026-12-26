"""Write the dashboard certificate's ACM validation record into the org zone.

The zone (aws.fugate.dev) lives in the management account. This account may
change only <label>.aws.fugate.dev and below, through the dns-delegated role
the DNS provisioner made for it. CloudFormation cannot write a validation
record across accounts, so this runs beside the certificate (no dependency on
it, so it starts while the certificate waits), finds the pending certificate
by domain name and UPSERTs its CNAME.
"""
from __future__ import annotations

import json
import logging
import os
import time

import boto3

LOG = logging.getLogger()
LOG.setLevel(logging.INFO)

ROLE_ARN = os.environ["DNS_ROLE_ARN"]
ZONE_ID = os.environ["ZONE_ID"]


def log(**fields) -> None:
    LOG.info(json.dumps(fields, sort_keys=True, default=str))


def route53():
    sts = boto3.client("sts")
    c = sts.assume_role(RoleArn=ROLE_ARN, RoleSessionName="probe-dashboard-dns")["Credentials"]
    return boto3.client(
        "route53",
        aws_access_key_id=c["AccessKeyId"],
        aws_secret_access_key=c["SecretAccessKey"],
        aws_session_token=c["SessionToken"],
    )


def find(acm, domain: str, statuses: list[str]) -> list[str]:
    arns = []
    for page in acm.get_paginator("list_certificates").paginate(CertificateStatuses=statuses):
        arns += [c["CertificateArn"] for c in page["CertificateSummaryList"] if c["DomainName"] == domain]
    return arns


def validation_record(domain: str, deadline: float) -> dict | None:
    """The pending certificate's CNAME, or None if the certificate is already issued."""
    acm = boto3.client("acm")
    while time.time() < deadline:
        for arn in find(acm, domain, ["PENDING_VALIDATION"]):
            cert = acm.describe_certificate(CertificateArn=arn)["Certificate"]
            # Only the primary name is in this zone. SANs outside it (e.g. a
            # Cloudflare name) are validated by hand, and ACM's order varies.
            opts = [o for o in cert.get("DomainValidationOptions", []) if o.get("DomainName") == domain]
            rr = opts[0].get("ResourceRecord") if opts else None
            if rr:
                log(msg="found pending certificate", arn=arn, record=rr["Name"])
                return rr
        if find(acm, domain, ["ISSUED"]):
            log(msg="certificate already issued", domain=domain)
            return None
        time.sleep(10)
    raise TimeoutError(f"no pending ACM certificate for {domain}")


def handler(event, context):
    domain = event["ResourceProperties"]["DomainName"]
    physical = f"acm-validation-{domain}"
    if event["RequestType"] == "Delete":
        # The record is harmless and ACM may reuse it; leave it.
        return {"PhysicalResourceId": event.get("PhysicalResourceId", physical)}
    rr = validation_record(domain, time.time() + context.get_remaining_time_in_millis() / 1000 - 30)
    if rr:
        route53().change_resource_record_sets(HostedZoneId=ZONE_ID, ChangeBatch={"Changes": [{
            "Action": "UPSERT",
            "ResourceRecordSet": {
                "Name": rr["Name"], "Type": rr["Type"], "TTL": 300,
                "ResourceRecords": [{"Value": rr["Value"]}],
            },
        }]})
        log(msg="validation record written", name=rr["Name"])
    return {"PhysicalResourceId": physical}
