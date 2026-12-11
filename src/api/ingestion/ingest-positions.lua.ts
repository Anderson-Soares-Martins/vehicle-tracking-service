import { LuaScript } from '../../infra/lua-script.js';

export const ingestPositionsScript = new LuaScript(`
local accepted = 0
for i = 3, #KEYS do
  if redis.call('SET', KEYS[i], '1', 'NX', 'PX', ARGV[3]) then
    redis.call('XADD', KEYS[1], '*', 'position', ARGV[i + 1])
    accepted = accepted + 1
  end
end
redis.call('ZADD', KEYS[2], ARGV[2], ARGV[1])
return accepted
`);
