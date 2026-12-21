import { z } from "zod";

export const GraphWebhookJobPayloadSchema = z.object({
	tenant_id: z.string().uuid(),
	salesperson_id: z.string().uuid(),
	subscription_id: z.string(),
	change_type: z.enum(["created", "updated", "deleted"]),
	resource_id: z.string(),
	received_at_utc: z.string().datetime(),
});

export type GraphWebhookJobPayload = z.infer<
	typeof GraphWebhookJobPayloadSchema
>;

const id = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.@+=~-]{0,511}$/);
export const graphNotification = z.object({
	id: id.optional(),
	subscriptionId: id,
	clientState: z.string().min(1).max(128),
	tenantId: id,
	resource: z.string().min(1).max(1200).optional(),
	subscriptionExpirationDateTime: z.string().datetime({ offset: true }),
	changeType: z.enum(["created", "updated", "deleted"]).optional(),
	lifecycleEvent: z
		.enum(["missed", "subscriptionRemoved", "reauthorizationRequired"])
		.optional(),
	resourceData: z
		.object({
			id: id,
			"@odata.type": z.string().optional(),
			"@odata.id": z.string().optional(),
		})
		.optional(),
	encryptedContent: z.never().optional(),
});
export const graphBatch = z.object({
	value: z.array(z.unknown()).min(1).max(50),
	validationTokens: z.never().optional(),
});
