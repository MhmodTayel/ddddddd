-- inflow-flush.lua: a Front API pod flushes its in-memory try-pass counter (once per second per room).
-- KEYS: 1 inflow hash   ARGV: 1 podId, 2 count, 3 hashTtlSec
-- Field `{podId}:{epochSec}` (Redis TIME). Old fields are removed by the controller (safetynet.lua);
-- the PEXPIRE is only a backstop for rooms nobody controls any more.
local tm = redis.call("TIME")
local sec = tonumber(tm[1])
redis.call("HINCRBY", KEYS[1], ARGV[1] .. ":" .. string.format("%d", sec), tonumber(ARGV[2]))
redis.call("EXPIRE", KEYS[1], tonumber(ARGV[3]))
return { "OK" }
