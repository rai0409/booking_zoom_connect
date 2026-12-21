"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.graphBatch = exports.graphNotification = exports.GraphWebhookJobPayloadSchema = void 0;
const zod_1 = require("zod");
exports.GraphWebhookJobPayloadSchema = zod_1.z.object({
    tenant_id: zod_1.z.string().uuid(),
    salesperson_id: zod_1.z.string().uuid(),
    subscription_id: zod_1.z.string(),
    change_type: zod_1.z.enum(["created", "updated", "deleted"]),
    resource_id: zod_1.z.string(),
    received_at_utc: zod_1.z.string().datetime(),
});
const id = zod_1.z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.@+=~-]{0,511}$/);
exports.graphNotification = zod_1.z.object({
    id: id.optional(),
    subscriptionId: id,
    clientState: zod_1.z.string().min(1).max(128),
    tenantId: id,
    resource: zod_1.z.string().min(1).max(1200).optional(),
    subscriptionExpirationDateTime: zod_1.z.string().datetime({ offset: true }),
    changeType: zod_1.z.enum(["created", "updated", "deleted"]).optional(),
    lifecycleEvent: zod_1.z
        .enum(["missed", "subscriptionRemoved", "reauthorizationRequired"])
        .optional(),
    resourceData: zod_1.z
        .object({
        id: id,
        "@odata.type": zod_1.z.string().optional(),
        "@odata.id": zod_1.z.string().optional(),
    })
        .optional(),
    encryptedContent: zod_1.z.never().optional(),
});
exports.graphBatch = zod_1.z.object({
    value: zod_1.z.array(zod_1.z.unknown()).min(1).max(50),
    validationTokens: zod_1.z.never().optional(),
});
