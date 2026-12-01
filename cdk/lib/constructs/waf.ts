import { GuStack, type GuStackProps } from '@guardian/cdk/lib/constructs/core';
import { type App, ArnFormat, CfnOutput } from 'aws-cdk-lib';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnLoggingConfiguration, CfnWebACL } from 'aws-cdk-lib/aws-wafv2';

const redactedHeaders = ['authorization', 'cookie', 'csrf-token'];

type ManagedRuleGroup = {
	name: string;
	/** Block matching requests. Otherwise matches are only counted (log-only). */
	block?: boolean;
	/** Rules within the group that only count, even when the group blocks. */
	excludedRules?: string[];
	/** Rules within the group whose action is overridden to COUNT (RuleActionOverrides). */
	countOnlyRules?: string[];
};

// Same baseline as other editorial tools (e.g. Media Atom Maker).
const managedRuleGroups: ManagedRuleGroup[] = [
	{
		name: 'AWSManagedRulesCommonRuleSet',
		block: true,
		// Size limits catch legitimate large requests; same exclusions as Media Atom Maker
		excludedRules: ['SizeRestrictions_BODY', 'SizeRestrictions_QUERYSTRING'],
	},
	{ name: 'AWSManagedRulesKnownBadInputsRuleSet', block: true },
	{ name: 'AWSManagedRulesAdminProtectionRuleSet', block: true },
	{ name: 'AWSManagedRulesAmazonIpReputationList', block: true },
	{
		name: 'AWSManagedRulesAnonymousIpList',
		block: true,
		// Hosting provider IPs match legitimate traffic; same override as Media Atom Maker
		countOnlyRules: ['HostingProviderIPList'],
	},
	{ name: 'AWSManagedRulesLinuxRuleSet', block: true },
	{ name: 'AWSManagedRulesUnixRuleSet', block: true },
];

const managedRuleGroupRule = (
	{
		name,
		block = false,
		excludedRules = [],
		countOnlyRules = [],
	}: ManagedRuleGroup,
	index: number,
): CfnWebACL.RuleProperty => ({
	name: `AWS-${name}`,
	priority: index + 1,
	overrideAction: block ? { none: {} } : { count: {} },
	statement: {
		managedRuleGroupStatement: {
			vendorName: 'AWS',
			name,
			...(excludedRules.length > 0 && {
				excludedRules: excludedRules.map((rule) => ({ name: rule })),
			}),
			...(countOnlyRules.length > 0 && {
				ruleActionOverrides: countOnlyRules.map((rule) => ({
					name: rule,
					actionToUse: { count: {} },
				})),
			}),
		},
	},
	visibilityConfig: {
		cloudWatchMetricsEnabled: true,
		metricName: `AWS-${name}`,
		sampledRequestsEnabled: true,
	},
});

/**
 * AWS WAF Web ACL for Newswires CloudFront distribution.
 *
 * Rules included:
 * - AWS managed rule groups, all blocking (same as Media Atom Maker), except the
 *   Common Rule Set's size-restriction rules and the Anonymous IP List's
 *   HostingProviderIPList, which only count
 * - Rate limiting (2000 requests per 5 minutes per IP), COUNT/log-only
 *
 * Full request logs are written to the CloudWatch log group
 * `aws-waf-logs-newswires-<STAGE>` in us-east-1.
 */
export class NewswiresWaf extends GuStack {
	public readonly webAcl: CfnWebACL;

	constructor(scope: App, id: string, props: GuStackProps) {
		super(scope, id, {
			env: {
				region: 'us-east-1', // CloudFront WAF must be in us-east-1
			},
			...props,
		});

		this.webAcl = new CfnWebACL(this, 'WebAcl', {
			scope: 'CLOUDFRONT',
			defaultAction: { allow: {} },
			name: `newswires-waf-${this.stage}`,
			visibilityConfig: {
				cloudWatchMetricsEnabled: true,
				metricName: `newswires-waf-${this.stage}`,
				sampledRequestsEnabled: true,
			},
			// Masks auth/session headers in both WAF logs and sampled requests
			dataProtectionConfig: {
				dataProtections: redactedHeaders.map((header) => ({
					action: 'SUBSTITUTION',
					field: { fieldType: 'SINGLE_HEADER', fieldKeys: [header] },
				})),
			},
			rules: [
				...managedRuleGroups.map(managedRuleGroupRule),
				{
					name: 'RateLimitRule',
					priority: managedRuleGroups.length + 1,
					action: { count: {} },
					statement: {
						rateBasedStatement: {
							limit: 2000,
							aggregateKeyType: 'IP',
						},
					},
					visibilityConfig: {
						cloudWatchMetricsEnabled: true,
						metricName: 'RateLimitRuleMetrics',
						sampledRequestsEnabled: true,
					},
				},
			],
		});

		// WAF requires the log group name to start with `aws-waf-logs-`
		const logGroupName = `aws-waf-logs-newswires-${this.stage}`;
		const logGroup = new LogGroup(this, 'WafLogGroup', {
			logGroupName,
			retention: RetentionDays.TWO_WEEKS,
		});

		// Grant WAF's log delivery service write access up front, so WAF doesn't
		// have to create a resource policy at deploy time (which needs logs:PutResourcePolicy)
		const { policyDependable } = logGroup.addToResourcePolicy(
			new PolicyStatement({
				principals: [new ServicePrincipal('delivery.logs.amazonaws.com')],
				actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
				resources: [logGroup.logGroupArn],
				conditions: {
					StringEquals: { 'aws:SourceAccount': this.account },
					ArnLike: {
						'aws:SourceArn': this.formatArn({ service: 'logs', resource: '*' }),
					},
				},
			}),
		);

		const loggingConfiguration = new CfnLoggingConfiguration(
			this,
			'WafLogging',
			{
				resourceArn: this.webAcl.attrArn,
				// WAF rejects the `:*`-suffixed ARN that LogGroup.logGroupArn resolves to
				logDestinationConfigs: [
					this.formatArn({
						service: 'logs',
						resource: 'log-group',
						resourceName: logGroupName,
						arnFormat: ArnFormat.COLON_RESOURCE_NAME,
					}),
				],
			},
		);
		loggingConfiguration.node.addDependency(logGroup);
		if (policyDependable) {
			loggingConfiguration.node.addDependency(policyDependable);
		}

		// The Newswires stack (eu-west-1) cannot reference this us-east-1 stack directly.
		// Copy this value into SSM in eu-west-1 at /<STAGE>/editorial-feeds/newswires/cloudfront/webAclArn
		new CfnOutput(this, 'WebAclArn', {
			value: this.webAcl.attrArn,
		});
	}
}
