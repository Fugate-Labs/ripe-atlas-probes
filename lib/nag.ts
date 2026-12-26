// Vendored from fugate-labs-aws lib/nag.ts @ a9e16a0 (private). Keep in sync.
import { Stack, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { IConstruct } from 'constructs';

/** Acknowledge cdk-nag findings on one construct, each with its reason. */
export function ack(scope: IConstruct, findings: Record<string, string>) {
  for (const [id, reason] of Object.entries(findings)) {
    Validations.of(scope).acknowledge({ id, reason });
  }
}

/**
 * Swap a Lambda role's AWSLambdaBasicExecutionRole (logs:* on every log
 * group in the account) for write access to the function's own log group.
 */
export function ownLogGroupOnly(fn: lambda.Function, logGroup: logs.ILogGroup) {
  const role = fn.role as iam.Role;
  (role.node.defaultChild as iam.CfnRole).managedPolicyArns = undefined;
  logGroup.grantWrite(role);
}

/**
 * CDK's own singleton Lambdas (BucketDeployment, AwsCustomResource): their
 * role, policy and runtime come from aws-cdk-lib and change with it.
 */
export function ackCdkSingletons(stack: Stack, idPrefix: string, findings: Record<string, string>) {
  for (const child of stack.node.children) {
    if (child.node.id.startsWith(idPrefix)) ack(child, findings);
  }
}
