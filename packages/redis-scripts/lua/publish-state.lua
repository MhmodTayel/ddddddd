-- publish-state.lua: controller publishes the signed RoomStateDoc (fenced).
-- KEYS: lease, statejws. ARGV: controllerId, epoch, jws, ttlMs
if redis.call("GET", KEYS[1]) ~= (ARGV[1] .. ":" .. ARGV[2]) then
  return { "FENCED" }
end
redis.call("SET", KEYS[2], ARGV[3], "PX", ARGV[4])
return { "OK" }
