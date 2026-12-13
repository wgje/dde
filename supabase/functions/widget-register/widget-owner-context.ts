import { createServiceRoleClient, sha256Hex } from '../_shared/widget-common.ts';

type ContextInput = {
  client: ReturnType<typeof createServiceRoleClient>;
  userId: string;
  deviceId: unknown;
  installationId: unknown;
  hostInstanceId: unknown;
  deviceSecret: unknown;
};

type ContextResult = { status: number; body: Record<string, unknown> };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const fail = (status: number, code: string): ContextResult => ({ status, body: { code, error: 'Widget owner context unavailable' } });

/** Binding-read-only: rate-limit accounting is performed by the authenticated caller. */
export async function resolveWidgetOwnerContext(input: ContextInput): Promise<ContextResult> {
  const { client, userId, deviceId, installationId, hostInstanceId, deviceSecret } = input;
  if (!uuid(userId) || !uuid(deviceId) || !uuid(installationId)
    || typeof hostInstanceId !== 'string' || !/^[1-9][0-9]{0,9}$/.test(hostInstanceId)
    || Number(hostInstanceId) > 2147483647
    || typeof deviceSecret !== 'string' || deviceSecret.length < 16 || deviceSecret.length > 128
    || deviceSecret.trim() !== deviceSecret) return fail(400, 'INVALID_OWNER_CONTEXT');

  try {
    const { data: device, error: deviceError } = await client.from('widget_devices')
      .select('id,platform,installation_id,secret_hash').eq('id', deviceId).maybeSingle();
    if (deviceError) return fail(500, 'OWNER_CONTEXT_DEVICE_LOOKUP_FAILED');
    let instanceId: string | null = null;
    if (device !== null) {
      if (!record(device) || device.id !== deviceId || typeof device.secret_hash !== 'string'
        || !/^[0-9a-f]{64}$/.test(device.secret_hash)) return fail(500, 'OWNER_CONTEXT_DEVICE_INVALID');
      if (device.installation_id !== installationId || device.platform !== 'android-widget') {
        return fail(409, 'DEVICE_INSTALLATION_MISMATCH');
      }
      const secretHash = await sha256Hex(deviceSecret);
      let difference = 0;
      for (let i = 0; i < 64; i += 1) difference |= secretHash.charCodeAt(i) ^ device.secret_hash.charCodeAt(i);
      if (difference !== 0) return fail(401, 'DEVICE_PROOF_REQUIRED');

      // Do not filter revoked_at: an owner returning to the same host must recover
      // the original client-generated UUID, including its retired history row.
      const { data: instances, error: instanceError } = await client.from('widget_instances')
        .select('id,user_id,device_id,host_instance_id')
        .eq('device_id', deviceId).eq('user_id', userId).eq('host_instance_id', hostInstanceId).limit(2);
      if (instanceError) return fail(500, 'OWNER_CONTEXT_INSTANCE_LOOKUP_FAILED');
      if (!Array.isArray(instances) || instances.length > 1) return fail(409, 'OWNER_INSTANCE_IDENTITY_AMBIGUOUS');
      if (instances.length === 1) {
        const instance = instances[0];
        if (!record(instance) || !uuid(instance.id) || instance.user_id !== userId
          || instance.device_id !== deviceId || instance.host_instance_id !== hostInstanceId) {
          return fail(409, 'OWNER_INSTANCE_IDENTITY_AMBIGUOUS');
        }
        instanceId = instance.id;
      }
    }
    return { status: 200, body: { protocolVersion: 2, ownerUserId: userId,
      deviceId, installationId, hostInstanceId, instanceId } };
  } catch {
    // SDK exceptions must not echo SQL details, secret material or foreign rows.
    return fail(500, 'OWNER_CONTEXT_LOOKUP_FAILED');
  }
}
