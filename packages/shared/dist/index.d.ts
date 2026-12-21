import { z } from "zod";
export declare const GraphWebhookJobPayloadSchema: z.ZodObject<{
    tenant_id: z.ZodString;
    salesperson_id: z.ZodString;
    subscription_id: z.ZodString;
    change_type: z.ZodEnum<{
        created: "created";
        updated: "updated";
        deleted: "deleted";
    }>;
    resource_id: z.ZodString;
    received_at_utc: z.ZodString;
}, z.core.$strip>;
export type GraphWebhookJobPayload = z.infer<typeof GraphWebhookJobPayloadSchema>;
export declare const graphNotification: z.ZodObject<{
    id: z.ZodOptional<z.ZodString>;
    subscriptionId: z.ZodString;
    clientState: z.ZodString;
    tenantId: z.ZodString;
    resource: z.ZodOptional<z.ZodString>;
    subscriptionExpirationDateTime: z.ZodString;
    changeType: z.ZodOptional<z.ZodEnum<{
        created: "created";
        updated: "updated";
        deleted: "deleted";
    }>>;
    lifecycleEvent: z.ZodOptional<z.ZodEnum<{
        missed: "missed";
        subscriptionRemoved: "subscriptionRemoved";
        reauthorizationRequired: "reauthorizationRequired";
    }>>;
    resourceData: z.ZodOptional<z.ZodObject<{
        id: z.ZodString;
        "@odata.type": z.ZodOptional<z.ZodString>;
        "@odata.id": z.ZodOptional<z.ZodString>;
    }, z.core.$strip>>;
    encryptedContent: z.ZodOptional<z.ZodNever>;
}, z.core.$strip>;
export declare const graphBatch: z.ZodObject<{
    value: z.ZodArray<z.ZodUnknown>;
    validationTokens: z.ZodOptional<z.ZodNever>;
}, z.core.$strip>;
