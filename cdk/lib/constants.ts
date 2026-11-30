import * as lambda from 'aws-cdk-lib/aws-lambda';

export const LAMBDA_RUNTIME = lambda.Runtime.NODEJS_22_X;
export const LAMBDA_ARCHITECTURE = lambda.Architecture.ARM_64;

export const appName = 'newswires';

/**
 * ID of the AWS-managed prefix list `com.amazonaws.global.cloudfront.origin-facing`
 * in eu-west-1: the IP ranges CloudFront uses to connect to origins.
 * Also used by Media Atom Maker and Grid (guardian/editorial-tools-platform).
 */
export const CLOUDFRONT_ORIGIN_FACING_PREFIX_LIST_ID = 'pl-4fa04526';
