import type { GuStackProps } from '@guardian/cdk/lib/constructs/core';
import { GuStack } from '@guardian/cdk/lib/constructs/core';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { CLOUDFRONT_ORIGIN_FACING_PREFIX_LIST_ID } from './constants';
import { Newswires } from './newswires';

class MockWiresFeedsStack extends GuStack {
	public readonly mockSourceQueue: Queue;
	public readonly mockFingerpostQueue: Queue;
	public readonly mockSnsTopic: Topic;
	constructor(scope: App, id: string, props: GuStackProps) {
		super(scope, id, props);
		this.mockSourceQueue = new Queue(this, 'MockSourceQueue');
		this.mockFingerpostQueue = new Queue(this, 'MockFingerpostQueue');
		this.mockSnsTopic = new Topic(this, 'MockSnsTopic');
	}
}

const createNewswiresStack = () => {
	const app = new App();

	const { mockFingerpostQueue, mockSourceQueue, mockSnsTopic } =
		new MockWiresFeedsStack(app, 'mockWiresFeeds', {
			env: { region: 'eu-west-1' },
			stack: 'editorial-feeds',
			stage: 'TEST',
		});

	return new Newswires(app, 'Newswires', {
		env: { region: 'eu-west-1' },
		stack: 'editorial-feeds',
		stage: 'TEST',
		domainName: 'newswires.TEST.dev-gutools.co.uk',
		emailDomainName: 'emails.newswires.TEST.dev-gutools.co.uk',
		enableMonitoring: true,
		fingerpostQueue: mockFingerpostQueue,
		sourceQueue: mockSourceQueue,
		alarmSnsTopic: mockSnsTopic,
	});
};

describe('The Newswires stack', () => {
	it('matches the snapshot', () => {
		const template = Template.fromStack(createNewswiresStack());
		expect(template.toJSON()).toMatchSnapshot();
	}, 15000);

	it('only allows CloudFront to reach the load balancer', () => {
		const template = Template.fromStack(createNewswiresStack());

		const resources = (type: string) =>
			Object.values(template.findResources(type)) as Array<{
				Properties?: Record<string, unknown>;
			}>;
		const ingressRules = [
			...resources('AWS::EC2::SecurityGroup').flatMap(
				(sg) =>
					(sg.Properties?.SecurityGroupIngress as unknown[] | undefined) ?? [],
			),
			...resources('AWS::EC2::SecurityGroupIngress').map(
				(rule) => rule.Properties,
			),
		];

		expect(ingressRules).not.toContainEqual(
			expect.objectContaining({ CidrIp: '0.0.0.0/0' }),
		);
		expect(ingressRules).not.toContainEqual(
			expect.objectContaining({ CidrIpv6: '::/0' }),
		);

		template.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
			IpProtocol: 'tcp',
			FromPort: 443,
			ToPort: 443,
			SourcePrefixListId: CLOUDFRONT_ORIGIN_FACING_PREFIX_LIST_ID,
		});
	}, 15000);
});
