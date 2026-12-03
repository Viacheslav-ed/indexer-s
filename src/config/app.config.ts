import { registerAs } from '@nestjs/config';
import { readHost, readInt, readString } from './env';
import { parseRoles } from './roles';

export default registerAs('app', () => ({
  nodeEnv: readString('NODE_ENV', 'development'),
  // Loopback by default: /stats, /metrics and the RPC proxy have no auth. Not
  // HOST, which some shells export as the machine's name.
  host: readHost('HTTP_HOST', '127.0.0.1'),
  port: readInt('PORT', 3000, { min: 1, max: 65535 }),
  roles: parseRoles(process.env.ROLE),
}));
