import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from '@/lib/openapi/init';
import { storageCommand } from '@/lib/services/compute/providers/linode/storage-actions';
import { settingsChange } from '@/lib/services/compute/providers/linode/management';
import { fleetRequest } from '@/lib/services/compute/fleet-management';
import { mobilityRequest } from '@/lib/services/compute/providers/linode/mobility-eligibility';
import { networkChange } from '@/lib/services/compute/providers/linode/network-handler';

import { ErrorResponseSchema, ValidationErrorResponseSchema } from '@/lib/openapi/schemas/common';
import {
  ComputeActionRequestSchema,
  ComputeActionResponseSchema,
  ComputeBackupsActionRequestSchema,
  ComputeBackupsActionResponseSchema,
  ComputeBackupsResponseSchema,
  ComputeImageListResponseSchema,
  ComputeInstanceDeleteResponseSchema,
  ComputeInstanceListResponseSchema,
  ComputeInstanceResponseSchema,
  ComputeRebuildAcceptedResponseSchema,
  ComputeRegionListResponseSchema,
  ComputeResizeAcceptedResponseSchema,
  ComputeResizeOptionsResponseSchema,
  ComputeTypeListResponseSchema,
  CreateComputeInstanceRequestSchema,
  CreateComputeInstanceResponseSchema,
  RebuildComputeInstanceRequestSchema,
  ResizeComputeInstanceRequestSchema,
  UpdateComputeInstanceRequestSchema,
} from '@/lib/openapi/schemas/compute';

/** Path param for the numeric instance id (servers.id). */
const instanceIdParam = z.object({
  instanceId: z.string().regex(/^\d+$/).openapi({
    example: '1042',
    description: 'Compute instance ID',
  }),
});

// Standard response blocks shared by every compute path.
const unauthorizedResponse = {
  description: 'Unauthorized - missing or invalid API key',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'UNAUTHORIZED', message: 'Missing or invalid API key' },
    },
  },
};

const rateLimitResponse = {
  description: 'Too many requests - rate limit exceeded',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please try again later.', details: { retry_after: 58 } },
    },
  },
};

const internalErrorResponse = (message: string) => ({
  description: 'Internal server error',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'INTERNAL_ERROR', message },
    },
  },
});

const invalidIdResponse = {
  description: 'Bad request - invalid instance ID format',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'INVALID_ID', message: 'Invalid instanceId format', details: { field: 'instanceId' } },
    },
  },
};

const forbiddenResponse = (action: 'access' | 'modify' | 'delete') => ({
  description: 'Forbidden',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'FORBIDDEN', message: `You do not have permission to ${action} this instance` },
    },
  },
});

const notFoundResponse = {
  description: 'Instance not found',
  content: {
    'application/json': {
      schema: ErrorResponseSchema,
      example: { error: 'NOT_FOUND', message: 'Instance not found' },
    },
  },
};

export function registerComputePaths(registry: OpenAPIRegistry) {

// GET /api/v1/compute/instances — List instances
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/instances',
  tags: ['Compute'],
  summary: 'List compute instances',
  description: 'Returns all compute instances owned by the authenticated user.',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of compute instances',
      content: {
        'application/json': {
          schema: ComputeInstanceListResponseSchema,
        },
      },
    },
    401: unauthorizedResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to fetch compute instances'),
  },
});

// POST /api/v1/compute/instances — Create instance
registry.registerPath({
  method: 'post',
  path: '/api/v1/compute/instances',
  tags: ['Compute'],
  summary: 'Create compute instance',
  description: 'Reserves one hour during provisioning. The temporary hold is released on settlement. Stopped instances remain billable. Poll GET /api/v1/compute/instances/{instanceId} to track provisioning.',
  security: [{ bearerAuth: [] }],
  request: {
    headers: z.object({ 'Idempotency-Key': z.string().optional().openapi({ description: 'Reuse the same key only when retrying the same deployment.' }) }),
    body: {
      description: 'Instance configuration',
      content: {
        'application/json': {
          schema: CreateComputeInstanceRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Instance creation started (status `provisioning`)',
      content: {
        'application/json': {
          schema: CreateComputeInstanceResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - validation error',
      content: {
        'application/json': {
          schema: ValidationErrorResponseSchema,
          example: {
            error: 'VALIDATION_ERROR',
            message: 'Invalid request body',
            validation_errors: [{ path: 'root_pass', message: 'Root password must be at least 11 characters' }],
          },
        },
      },
    },
    401: unauthorizedResponse,
    402: {
      description: 'Insufficient credits',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.boolean().openapi({ example: false }),
            error: z.string().openapi({ example: 'Insufficient balance. You need at least $0.04 to create this server.' }),
          }),
        },
      },
    },
    404: {
      description: 'Region unavailable',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.boolean().openapi({ example: false }),
            error: z.string().openapi({ example: 'This region is currently unavailable. Please select a different region.' }),
          }),
        },
      },
    },
    409: {
      description: 'Plan out of stock in the selected region',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.boolean().openapi({ example: false }),
            error: z.string().openapi({ example: 'This plan is out of stock in the selected region. Please pick a different region or plan.' }),
          }),
        },
      },
    },
    429: rateLimitResponse,
    503: {
      description: 'Deployments temporarily disabled or provider unavailable',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.boolean().openapi({ example: false }),
            error: z.string().openapi({ example: 'New server deployments are temporarily disabled. Please try again later.' }),
          }),
        },
      },
    },
  },
});

// GET /api/v1/compute/instances/{instanceId} — Get instance
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/instances/{instanceId}',
  tags: ['Compute'],
  summary: 'Get compute instance by ID',
  description: 'Returns detailed information about a specific compute instance.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
  },
  responses: {
    200: {
      description: 'Compute instance details',
      content: {
        'application/json': {
          schema: ComputeInstanceResponseSchema,
        },
      },
    },
    400: invalidIdResponse,
    401: unauthorizedResponse,
    403: forbiddenResponse('access'),
    404: notFoundResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to load instance'),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/instances/{instanceId}/network',
  tags: ['Compute'],
  summary: 'Get assigned addresses and monthly transfer',
  description: 'A null field indicates an unavailable measurement. An empty address list means no assigned addresses were reported. Transfer is usage in bytes for this instance during the current month.',
  security: [{ bearerAuth: [] }],
  request: { params: instanceIdParam },
  responses: {
    200: {
      description: 'Current instance network information',
      content: {
        'application/json': {
          schema: z.object({
            data: z.object({
              observed_at: z.string().datetime(),
              addresses: z.array(z.object({
                scope: z.enum(['public', 'private', 'vpc', 'link-local', 'routed']),
                family: z.enum(['IPv4', 'IPv6']),
                address: z.string(),
                prefix: z.number().int().nullable(),
                gateway: z.string().nullable(),
                reverse_dns: z.string().nullable(),
              })).nullable(),
              transfer_used_bytes: z.number().int().nonnegative().nullable(),
            }),
          }),
        },
      },
    },
    400: invalidIdResponse,
    401: unauthorizedResponse,
    403: forbiddenResponse('access'),
    404: notFoundResponse,
    422: { description: 'Instance does not support network inventory' },
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to load instance'),
    502: { description: 'Network data temporarily unavailable' },
  },
});

// More specific operations reuse the same validators as the HTTP handlers.
const vmErrors = {
  400: invalidIdResponse,
  401: unauthorizedResponse,
  403: forbiddenResponse('access'),
  404: notFoundResponse,
  409: { description: 'Server state changed or the operation conflicts with another action.' },
  422: { description: 'Unavailable for this server or configuration.' },
  429: rateLimitResponse,
  500: internalErrorResponse('Failed to load instance'),
  502: { description: 'Operation could not be confirmed. Refresh the instance before retrying.' },
  503: { description: 'Service temporarily unavailable.' },
};
const describeData = (description: string, schema: z.ZodTypeAny) => ({
  description,
  content: { 'application/json': { schema: z.object({ data: schema }) } },
});
registry.registerPath({
  method: 'get', path: '/api/v1/compute/instances/{instanceId}/interfaces',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'Read network interfaces and available revision history',
  request: { params: instanceIdParam },
  responses: { ...vmErrors, 200: describeData('Instance or profile networking', z.object({
    mode: z.enum(['instance', 'profiles', 'unsupported']), observedAt: z.string(), historySupported: z.boolean(),
    groups: z.array(z.object({
      profile: z.string().nullable(), helper: z.boolean().nullable(),
      adapters: z.array(z.object({
        kind: z.string(), verified: z.boolean(), firewallCount: z.number().nullable(),
        mac: z.string().nullable(), ipv4: z.string(), ipv6: z.string(),
        firewall: z.boolean().nullable(), addresses: z.array(z.string()), version: z.number().nullable(),
        updated: z.string().nullable(), primary: z.boolean().nullable(), active: z.boolean().nullable(),
      })),
    })),
    history: z.array(z.object({
      created: z.string(), version: z.number(), kind: z.string(), mac: z.string().nullable(),
      ipv4: z.boolean().nullable(), ipv6: z.boolean().nullable(),
    })).nullable(),
  })) },
});
registry.registerPath({
  method: 'get', path: '/api/v1/compute/backup-sources',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'List source instances or their eligible restore points',
  description: 'Omit server_id for owned candidate instances. Supply a server_id to check current backup and destination requirements.',
  request: { query: z.object({ server_id: z.string().regex(/^\d+$/).optional() }) },
  responses: { ...vmErrors, 200: describeData('Backup deployment sources', z.union([
    z.object({ servers: z.array(z.object({ id: z.number(), name: z.string(), region: z.string() })) }),
    z.object({ region: z.string(), points: z.array(z.object({
      id: z.number(), type: z.enum(['auto', 'snapshot']), created: z.string(),
      minimumDiskMB: z.number(), minimumMemoryMB: z.number(), minimumCPUs: z.number(),
    })) }),
  ])) },
});
const monthWindow = { month: z.string(), start: z.string(), end_exclusive: z.string() };
const monthlyTraffic = {
  time: z.number(), net_in_bytes_per_second: z.number().nonnegative(), net_out_bytes_per_second: z.number().nonnegative(),
};
registry.registerPath({
  method: 'get', path: '/api/v1/compute/instances/{instanceId}/metrics-history',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'Read historical instance measurements',
  description: 'Request a completed UTC month within the server lifetime and monitoring retention period. Each report contains complete samples from one source. Legacy reports omit source and include aggregate CPU (possibly above 100%) and blocks written. When source is monitor, CPU is normalized to 0–100% and disk activity is measured in IOPS. Timestamps are Unix seconds and traffic rates are bytes per second.',
  request: { params: instanceIdParam, query: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/) }) },
  responses: { ...vmErrors, 200: describeData('Available observations in this interval', z.union([
    z.object({
      ...monthWindow,
      samples: z.array(z.object({ ...monthlyTraffic, cpu_total_percent: z.number().nonnegative(), disk_blocks_written: z.number().nonnegative() })),
    }).strict(),
    z.object({
      ...monthWindow, source: z.literal('monitor'),
      samples: z.array(z.object({ ...monthlyTraffic, cpu_percent: z.number().min(0).max(100), disk_iops: z.number().nonnegative() })),
    }).strict(),
  ])) },
});
const register = (method: 'get' | 'post', segment: string, summary: string, description: string,
  response: z.ZodTypeAny, input?: z.ZodTypeAny, accepted?: z.ZodTypeAny) => registry.registerPath({
  method, path: segment === 'fleet' ? '/api/v1/compute/fleet' : '/api/v1/compute/instances/{instanceId}/' + segment,
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary, description,
  request: {
    ...(segment === 'fleet' ? (method === 'get' ? { query: z.object({ server_id: z.string().regex(/^\d+$/).optional() }) } : {}) : { params: instanceIdParam }),
    ...(input && { body: { required: true, content: { 'application/json': { schema: input } } } }),
  },
  responses: { ...vmErrors, 200: describeData('Result', response),
    ...(accepted && {202: describeData('Request accepted. Verify the final state separately.', accepted)}) },
});

const vmTarget = z.object({ region:z.string(),regionLabel:z.string(),type:z.string(),planClass:z.string(),
  vcpus:z.number(),memoryMB:z.number(),diskGB:z.number(),hourlyUSD:z.number() });
const operation = z.object({ id:z.string(), action:z.enum(['clone','upgrade','migrate']),
  state:z.enum(['submitting','observing','review','failed','completed']), message:z.string(), server_id:z.number(), created_at:z.string() });
register('get','mobility','Read clone, migration and upgrade options',
  'Returns eligible targets, current pricing and the last five operations. Some configurations cannot be moved.',
  z.object({eligible:z.boolean(),reason:z.string().nullable(),currentHourlyUSD:z.number(),clone:vmTarget.nullable(),
    migrations:z.array(vmTarget),upgrade:vmTarget.nullable(),operations:z.array(operation)}));
register('post','mobility','Submit a clone, migration or plan upgrade',
  'Stop the VM and request a fresh quote first. Reuse the same request ID for retries. A new clone is separately billable even when stopped.',
  operation,mobilityRequest,operation);

const memberRole = z.enum(['viewer','operator']);
const alertRule = z.object({cpu_percent:z.number().nullable(),transfer_gb:z.number().nullable(),maintenance:z.boolean(),
  last_checked_at:z.string().nullable(),last_error:z.string().nullable()});
register('get','fleet','Read shared VM status or owner settings',
  'Omit server_id to list machines shared with this user. Owners supply server_id for grants and alert preferences.',
  z.union([z.array(z.object({id:z.number(),name:z.string(),status:z.string(),location:z.string().nullable(),role:memberRole})),
    z.object({members:z.array(z.object({member_id:z.string(),role:memberRole})),rule:alertRule.nullable()})]));
const powerResults = z.array(z.object({id:z.number(),outcome:z.enum(['failed','pending','unchanged','confirmed']),message:z.string()}));
register('post','fleet','Change a role, set alerts or request batch power changes',
  'Only the owner can manage settings. Power changes require owner or operator access and exact names for 1–12 VMs. Inspect each result independently.',
  z.union([z.object({saved:z.boolean()}),powerResults]),fleetRequest,powerResults);

const networkInventory = z.object({
  reapplyReason:z.string().nullable(), restoreAvailable:z.boolean(), editOptions:z.record(z.unknown()).nullable(),
  active:z.boolean(),pending:z.boolean(),legacy:z.boolean(),included:z.array(z.string()),
  managementPort:z.number().nullable(),backendPort:z.number().nullable(),loadBalancers:z.number().nullable(),
  network:z.object({key:z.string(),revision:z.string(),cidr:z.string()}).nullable(),
  resources:z.array(z.object({key:z.string(),kind:z.string(),state:z.string(),revision:z.string(),
    address:z.string().nullable(),rules:z.record(z.unknown()).nullable()})),
});
register('get','network-resources','View managed networks and available actions',
  'Lists eligible services and managed resources for the selected instance. The operator must approve any included extras.',networkInventory);
register('post','network-resources','Manage approved networking and firewall resources',
  'Changes require a stopped instance, explicit confirmation and current resource revisions. Preview returns a token for one-way interface upgrades.',
  z.union([z.object({token:z.string(),ip:z.string()}),z.object({confirmed:z.boolean()})]),networkChange,
  z.object({confirmed:z.literal(false),pending:z.literal(true)}));

const volumeLedger = z.object({
  region:z.string(), platform_funded:z.boolean(), max_gb:z.number(), max_volumes:z.number(),
  allocated_gb:z.number(), available_gb:z.number(), available_slots:z.number(),
  items:z.array(z.object({id:z.string(),label:z.string(),size_gb:z.number(),state:z.string()})),
});

const preferences = z.object({
  tags: z.array(z.string()), watchdog: z.boolean().nullable(),
  maintenance: z.enum(['migrate', 'restart']).nullable(),
  backups: z.object({ enabled: z.boolean().nullable(), last_successful: z.string().nullable(),
    day: z.string().nullable(), window: z.string().nullable() }),
});
registry.registerPath({
  method: 'get', path: '/api/v1/compute/instances/{instanceId}/management',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'Read instance settings, activity, firewall policies or traffic',
  description: 'Select a view. Activity returns up to 100 recent events. Transfer requires a month within the lifetime of the VM.',
  request: { params: instanceIdParam, query: z.object({
    view: z.enum(['settings', 'activity', 'firewalls', 'transfer']).optional(),
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  }) },
  responses: { ...vmErrors, 200: describeData('Selected instance view', z.union([
    preferences,
    z.array(z.object({ action: z.string(), status: z.string(), created: z.string(), progress: z.number().nullable(), duration: z.number().nullable() })),
    z.array(z.object({ enabled: z.boolean(), inbound: z.string(), outbound: z.string(), rule_count: z.number().nullable() })),
    z.object({ month: z.string(), bytes_in: z.number(), bytes_out: z.number(), bytes_total: z.number() }),
  ])) },
});
registry.registerPath({
  method: 'patch', path: '/api/v1/compute/instances/{instanceId}/management',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'Update one instance preference or reverse DNS record',
  description: 'Backup schedule windows are two hours in UTC. A null reverse DNS hostname restores the default for public IPv4. Tags replace customer-defined tags.',
  request: { params: instanceIdParam, body: { required: true, content: { 'application/json': { schema: settingsChange } } } },
  responses: { ...vmErrors, 200: describeData('Preference saved', z.object({ saved: z.boolean(), settings: preferences.optional() })) },
});
registry.registerPath({
  method: 'get', path: '/api/v1/compute/instances/{instanceId}/storage',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'List disks, boot profiles and attached volumes',
  description: 'Omit the query for inventory. Select exactly one of disk_id, profile_id or view=volumes for details.',
  request: { params: instanceIdParam, query: z.object({disk_id:z.string().optional(),profile_id:z.string().optional(),view:z.literal('volumes').optional()}) },
  responses: { ...vmErrors, 200: describeData('Current storage inventory and action eligibility', z.union([z.object({
    block_storage:volumeLedger.nullable(),
    observed_at: z.string(), state: z.string(), read_only_reason: z.string().nullable(),
    rescue_network: z.enum(['public', 'existing']).nullable(),
    capacity_mb: z.number(), allocated_mb: z.number(), unallocated_mb: z.number(), can_create_profile: z.boolean(),
    disks: z.array(z.object({
      id: z.number(), label: z.string(), size_mb: z.number(), filesystem: z.string(),
      status: z.string(), encrypted: z.boolean().nullable(),
      can_delete: z.boolean(), can_grow: z.boolean(), can_clone: z.boolean(), can_reset_password:z.boolean(),
    })),
    profiles: z.array(z.object({
      id: z.number(), label: z.string(), root_device: z.string().nullable(), kernel: z.string().nullable(),
      bootable: z.boolean(), editable: z.boolean(), can_delete: z.boolean(),
      devices: z.array(z.object({ slot: z.string(), kind: z.string(), disk_id: z.number().optional(), volume_label: z.string().optional() })),
    })),
    volumes: z.array(z.object({ label: z.string(), size_gb: z.number(), status: z.string() })),
    volumes_complete: z.boolean(),
  }),volumeLedger,
    z.object({disk:z.record(z.unknown()),profiles:z.array(z.record(z.unknown())),created_at:z.string().nullable(),updated_at:z.string().nullable()}),
    z.object({profile:z.record(z.unknown()),disks:z.array(z.record(z.unknown())),created_at:z.string().nullable(),updated_at:z.string().nullable()}),
  ])) },
});
registry.registerPath({
  method: 'post', path: '/api/v1/compute/instances/{instanceId}/storage',
  tags: ['Compute'], security: [{ bearerAuth: [] }], summary: 'Submit a confirmed storage or boot operation',
  description: 'Read inventory before changing a stopped server. For deletion, supply the current label. Refresh inventory to verify completion.',
  request: { params: instanceIdParam, body: { required: true, content: { 'application/json': { schema: storageCommand } } } },
  responses: { ...vmErrors, 202: describeData('Operation accepted', z.object({ action: z.string(), status: z.literal('accepted'), volume_id:z.string().optional() })) },
});

// PATCH /api/v1/compute/instances/{instanceId} — Update instance
registry.registerPath({
  method: 'patch',
  path: '/api/v1/compute/instances/{instanceId}',
  tags: ['Compute'],
  summary: 'Update compute instance',
  description: 'Updates the instance label. For Linode-backed instances the label is also pushed upstream (best-effort).',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
    body: {
      description: 'Instance update payload',
      content: {
        'application/json': {
          schema: UpdateComputeInstanceRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Compute instance updated',
      content: {
        'application/json': {
          schema: ComputeInstanceResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - validation error or invalid instance ID',
      content: {
        'application/json': {
          schema: z.union([ValidationErrorResponseSchema, ErrorResponseSchema]),
          examples: {
            validation: {
              summary: 'Body validation error',
              value: {
                error: 'VALIDATION_ERROR',
                message: 'Invalid request body',
                validation_errors: [{ path: 'label', message: 'Label must be at least 3 characters' }],
              },
            },
            invalid_id: {
              summary: 'Invalid instance ID format',
              value: { error: 'INVALID_ID', message: 'Invalid instanceId format', details: { field: 'instanceId' } },
            },
          },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('modify'),
    404: notFoundResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to update instance'),
  },
});

// DELETE /api/v1/compute/instances/{instanceId} — Delete instance
registry.registerPath({
  method: 'delete',
  path: '/api/v1/compute/instances/{instanceId}',
  tags: ['Compute'],
  summary: 'Delete compute instance',
  description: 'Permanently deletes an unprotected instance. If cleanup_pending is true, billing or record cleanup still needs attention. Check the current state before retrying an unconfirmed removal.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
  },
  responses: {
    200: {
      description: 'Compute instance deleted',
      content: {
        'application/json': {
          schema: ComputeInstanceDeleteResponseSchema,
        },
      },
    },
    400: invalidIdResponse,
    401: unauthorizedResponse,
    403: forbiddenResponse('delete'),
    404: notFoundResponse,
    409: { description: 'Deletion protection is on or another deletion is pending.' },
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to delete instance'),
    502: { description: 'Instance deletion could not be confirmed.' },
    503: { description: 'Unable to verify deletion protection.' },
  },
});

// POST /api/v1/compute/instances/{instanceId}/actions — Power actions
registry.registerPath({
  method: 'post',
  path: '/api/v1/compute/instances/{instanceId}/actions',
  tags: ['Compute'],
  summary: 'Perform power action',
  description: 'Boots, reboots, or shuts down the instance. Shut-down instances continue to bill (delete the instance to stop billing).',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
    body: {
      description: 'Power action',
      content: {
        'application/json': {
          schema: ComputeActionRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Power action confirmed',
      content: {
        'application/json': {
          schema: ComputeActionResponseSchema,
        },
      },
    },
    202: {
      description: 'Request accepted. The response includes the last recorded state and pending=true. Refresh instance details to check completion.',
      content: { 'application/json': { schema: ComputeActionResponseSchema } },
    },
    400: {
      description: 'Bad request - validation error, invalid ID, or unsupported server',
      content: {
        'application/json': {
          schema: z.union([ValidationErrorResponseSchema, ErrorResponseSchema]),
          examples: {
            validation: {
              summary: 'Invalid action',
              value: {
                error: 'VALIDATION_ERROR',
                message: 'Invalid request body',
                validation_errors: [{ path: 'action', message: 'action must be one of: boot, reboot, shutdown' }],
              },
            },
            not_supported: {
              summary: 'Unsupported server',
              value: { error: 'NOT_SUPPORTED', message: 'Power actions are not supported for this server' },
            },
          },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('modify'),
    404: notFoundResponse,
    422: {
      description: 'Instance is still provisioning',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Instance is still provisioning' },
        },
      },
    },
    429: rateLimitResponse,
    502: {
      description: 'Provider error',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'PROVIDER_ERROR', message: 'Unable to reboot the instance. Please try again later.' },
        },
      },
    },
  },
});

// GET /api/v1/compute/instances/{instanceId}/resize — Resize options
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/instances/{instanceId}/resize',
  tags: ['Compute'],
  summary: 'List resize options',
  description: 'Returns the current plan and every plan the instance could resize to, annotated with availability and the price you would be billed after the resize.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
  },
  responses: {
    200: {
      description: 'Resize options',
      content: {
        'application/json': {
          schema: ComputeResizeOptionsResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - invalid ID or unsupported server',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'NOT_SUPPORTED', message: 'Resize is not supported for this server' },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('access'),
    404: notFoundResponse,
    422: {
      description: 'Instance is not fully provisioned',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Instance is not fully provisioned' },
        },
      },
    },
    429: rateLimitResponse,
    500: internalErrorResponse('Unable to load resize options'),
  },
});

// POST /api/v1/compute/instances/{instanceId}/resize — Start resize
registry.registerPath({
  method: 'post',
  path: '/api/v1/compute/instances/{instanceId}/resize',
  tags: ['Compute'],
  summary: 'Resize compute instance',
  description: 'Starts a resize to the target type. The instance is migrated in the background (it powers off, migrates, and boots back if it was running); billing is re-rated to the new plan price once the resize settles. Disk can only grow.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
    body: {
      description: 'Resize target',
      content: {
        'application/json': {
          schema: ResizeComputeInstanceRequestSchema,
        },
      },
    },
  },
  responses: {
    202: {
      description: 'Resize started — poll GET /api/v1/compute/instances/{instanceId} for completion',
      content: {
        'application/json': {
          schema: ComputeResizeAcceptedResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - validation error, unknown plan, or unsupported server',
      content: {
        'application/json': {
          schema: z.union([ValidationErrorResponseSchema, ErrorResponseSchema]),
          examples: {
            validation: {
              summary: 'Missing type',
              value: {
                error: 'VALIDATION_ERROR',
                message: 'Invalid request body',
                validation_errors: [{ path: 'type', message: 'type is required' }],
              },
            },
            unknown_plan: {
              summary: 'Unknown plan',
              value: { error: 'VALIDATION_ERROR', message: 'That plan is no longer available.' },
            },
          },
        },
      },
    },
    401: unauthorizedResponse,
    402: {
      description: 'Insufficient credits for the new plan rate',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INSUFFICIENT_BALANCE', message: 'Insufficient balance. You need at least $0.07 to resize.' },
        },
      },
    },
    403: forbiddenResponse('modify'),
    404: notFoundResponse,
    409: {
      description: 'Conflict - wrong state or plan unavailable',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'CONFLICT', message: 'Server must be running or stopped to resize.' },
        },
      },
    },
    422: {
      description: 'Instance configuration is incomplete',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Server configuration is incomplete.' },
        },
      },
    },
    429: rateLimitResponse,
    502: {
      description: 'Provider error',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'PROVIDER_ERROR', message: 'Unable to start the resize. Please try again.' },
        },
      },
    },
  },
});

// GET /api/v1/compute/instances/{instanceId}/backups — Backup state + list
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/instances/{instanceId}/backups',
  tags: ['Compute'],
  summary: 'List backups',
  description: 'Returns the backup add-on state, existing automatic backups and snapshot (when enabled), and the add-on price quote.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
  },
  responses: {
    200: {
      description: 'Backup overview',
      content: {
        'application/json': {
          schema: ComputeBackupsResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - invalid ID or unsupported server',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'NOT_SUPPORTED', message: 'Backups are not supported for this server' },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('access'),
    404: notFoundResponse,
    422: {
      description: 'Instance is still provisioning',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Instance is still provisioning' },
        },
      },
    },
    429: rateLimitResponse,
    502: {
      description: 'Provider error',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'PROVIDER_ERROR', message: 'Failed to load backups' },
        },
      },
    },
  },
});

// POST /api/v1/compute/instances/{instanceId}/backups — Backup actions
registry.registerPath({
  method: 'post',
  path: '/api/v1/compute/instances/{instanceId}/backups',
  tags: ['Compute'],
  summary: 'Manage backups',
  description: 'Enables or cancels the backups add-on (re-rates the hourly billing meter), takes a manual snapshot, or restores a backup in place. Restore returns 202 and proceeds in the background.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
    body: {
      description: 'Backup action',
      content: {
        'application/json': {
          schema: ComputeBackupsActionRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      description: 'Backup action completed',
      content: {
        'application/json': {
          schema: ComputeBackupsActionResponseSchema,
        },
      },
    },
    202: {
      description: 'Restore started',
      content: {
        'application/json': {
          schema: ComputeBackupsActionResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - validation error or invalid state',
      content: {
        'application/json': {
          schema: z.union([ValidationErrorResponseSchema, ErrorResponseSchema]),
          examples: {
            validation: {
              summary: 'Invalid action',
              value: {
                error: 'VALIDATION_ERROR',
                message: 'Invalid request body',
                validation_errors: [{ path: 'action', message: 'action must be one of: enable, cancel, snapshot, restore' }],
              },
            },
            already_enabled: {
              summary: 'Backups already enabled',
              value: { error: 'VALIDATION_ERROR', message: 'Backups are already enabled.' },
            },
          },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('modify'),
    404: notFoundResponse,
    422: {
      description: 'Instance is still provisioning',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Instance is still provisioning' },
        },
      },
    },
    429: rateLimitResponse,
    502: {
      description: 'Provider error',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'PROVIDER_ERROR', message: 'Backup operation failed' },
        },
      },
    },
  },
});

// POST /api/v1/compute/instances/{instanceId}/rebuild — Rebuild instance
registry.registerPath({
  method: 'post',
  path: '/api/v1/compute/instances/{instanceId}/rebuild',
  tags: ['Compute'],
  summary: 'Rebuild compute instance',
  description: 'Wipes all disks and redeploys the chosen image with a new root password (+ optional SSH keys). All data on the instance is destroyed. Proceeds in the background.',
  security: [{ bearerAuth: [] }],
  request: {
    params: instanceIdParam,
    body: {
      description: 'Rebuild configuration',
      content: {
        'application/json': {
          schema: RebuildComputeInstanceRequestSchema,
        },
      },
    },
  },
  responses: {
    202: {
      description: 'Rebuild started — poll GET /api/v1/compute/instances/{instanceId} for completion',
      content: {
        'application/json': {
          schema: ComputeRebuildAcceptedResponseSchema,
        },
      },
    },
    400: {
      description: 'Bad request - validation error, unknown image, or unsupported server',
      content: {
        'application/json': {
          schema: z.union([ValidationErrorResponseSchema, ErrorResponseSchema]),
          examples: {
            validation: {
              summary: 'Weak root password',
              value: {
                error: 'VALIDATION_ERROR',
                message: 'Invalid request body',
                validation_errors: [{ path: 'root_pass', message: 'Root password must be at least 11 characters' }],
              },
            },
            not_supported: {
              summary: 'Unsupported server',
              value: { error: 'VALIDATION_ERROR', message: 'Rebuild is not available for this server.' },
            },
          },
        },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse('modify'),
    404: notFoundResponse,
    409: {
      description: 'Instance must be running or stopped',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'CONFLICT', message: 'Server must be running or stopped to rebuild.' },
        },
      },
    },
    422: {
      description: 'Instance is still provisioning',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'INVALID_STATE', message: 'Server is still provisioning' },
        },
      },
    },
    429: rateLimitResponse,
    502: {
      description: 'Provider error',
      content: {
        'application/json': {
          schema: ErrorResponseSchema,
          example: { error: 'PROVIDER_ERROR', message: 'Unable to start the rebuild. Please try again.' },
        },
      },
    },
  },
});

// GET /api/v1/compute/regions — Region catalog
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/regions',
  tags: ['Compute'],
  summary: 'List compute regions',
  description: 'Returns the regions where compute instances can be deployed.',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of regions',
      content: {
        'application/json': {
          schema: ComputeRegionListResponseSchema,
        },
      },
    },
    401: unauthorizedResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to fetch compute regions'),
  },
});

// GET /api/v1/compute/types — Type catalog
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/types',
  tags: ['Compute'],
  summary: 'List compute types',
  description: 'Returns the available instance types with customer pricing (base price plus per-region overrides where applicable).',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of instance types',
      content: {
        'application/json': {
          schema: ComputeTypeListResponseSchema,
        },
      },
    },
    401: unauthorizedResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to fetch compute types'),
  },
});

// GET /api/v1/compute/images — Image catalog
registry.registerPath({
  method: 'get',
  path: '/api/v1/compute/images',
  tags: ['Compute'],
  summary: 'List compute images',
  description: 'Returns the OS images available for creating or rebuilding compute instances.',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      description: 'List of images',
      content: {
        'application/json': {
          schema: ComputeImageListResponseSchema,
        },
      },
    },
    401: unauthorizedResponse,
    429: rateLimitResponse,
    500: internalErrorResponse('Failed to fetch compute images'),
  },
});

} // end registerComputePaths
