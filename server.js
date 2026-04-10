const grpc = require('@grpc/grpc-js');
const protoLoader = require('@grpc/proto-loader');
const path = require('path');

const PROTO_PATH = path.join(__dirname, 'coprocess_object.proto');

const packageDef = protoLoader.loadSync(PROTO_PATH, {
  keepCase: true,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
  includeDirs: [__dirname],
});

const proto = grpc.loadPackageDefinition(packageDef).coprocess;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function getClientIp(headers) {
  const xff =
    headers['X-Forwarded-For'] ||
    headers['x-forwarded-for'] ||
    '';

  if (xff) {
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }

  return (
    headers['X-Real-Ip'] ||
    headers['x-real-ip'] ||
    '127.0.0.1'
  );
}

function getAllowedIps(metadata) {
  const raw = metadata['allowed_ips'];

  let str = '';
  if (typeof raw === 'string') {
    str = raw;
  } else if (raw && typeof raw === 'object') {
    str = raw.value || '';
  }

  return str
    .split(',')
    .map((ip) => ip.trim())
    .filter(Boolean);
}

function blockRequest(object, code, message) {
  const result = {
    ...object,
    request: {
      ...object.request,
      return_overrides: {
        response_code: code,
        response_error: message,
        override_error: true,
        headers: { 'Content-Type': 'application/json' },
        response_body: JSON.stringify({ error: message }),
      },
    },
  };

  console.log(
    '[blockRequest] request.return_overrides:',
    JSON.stringify(result.request.return_overrides, null, 2)
  );

  return result;
}

// ---------------------------------------------------------------------------
// Hook — name matches functionName in Tyk API definition exactly
// ---------------------------------------------------------------------------

function PostKeyAuth(call, callback) {
  const object = call.request;
  const headers = object.request.headers || {};

  const clientIp = getClientIp(headers);
  const metadata = object.metadata || {};
  const allowedIps = getAllowedIps(metadata);

  console.log('------------------------------------------------------------');
  console.log(`[PostKeyAuth] hook_type        : "${object.hook_type}"`);
  console.log(`[PostKeyAuth] X-Forwarded-For  : "${headers['X-Forwarded-For'] || headers['x-forwarded-for'] || '(none)'}"`);
  console.log(`[PostKeyAuth] Resolved IP      : "${clientIp}"`);
  console.log(`[PostKeyAuth] Allowed IPs      : ${JSON.stringify(allowedIps)}`);
  console.log(`[PostKeyAuth] Raw metadata     : ${JSON.stringify(metadata)}`);

  if (allowedIps.length === 0) {
    console.log('[PostKeyAuth] ❌ No allowed_ips on key — BLOCKING (403)');
    return callback(null, blockRequest(object, 403, 'Forbidden: no allowed_ips configured on this key'));
  }

  if (!allowedIps.includes(clientIp)) {
    console.log(`[PostKeyAuth] ❌ "${clientIp}" not in [${allowedIps.join(', ')}] — BLOCKING (403)`);
    return callback(null, blockRequest(object, 403, `Forbidden: IP ${clientIp} is not allowed`));
  }

  console.log(`[PostKeyAuth] ✅ "${clientIp}" is allowed — PASSING`);
  callback(null, object);
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

// Key matches hook_name sent by Tyk, which matches functionName in API definition
const hookHandlers = { PostKeyAuth };

const server = new grpc.Server();

server.addService(proto.Dispatcher.service, {
  Dispatch: function (call, callback) {
    const hookType = call.request.hook_type;
    const hookName = call.request.hook_name;

    console.log(`[Dispatch] hook_type: "${hookType}", hook_name: "${hookName}"`);

    const handler = hookHandlers[hookName];

    if (handler) {
      handler(call, callback);
    } else {
      console.log(`[Dispatch] No handler for hook_name "${hookName}" — passing through`);
      callback(null, call.request);
    }
  },
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const PORT = '0.0.0.0:5555';

server.bindAsync(PORT, grpc.ServerCredentials.createInsecure(), (err, port) => {
  if (err) {
    console.error('Failed to bind gRPC server:', err);
    process.exit(1);
  }
  console.log(`✅ gRPC plugin server running on port ${port}`);
});