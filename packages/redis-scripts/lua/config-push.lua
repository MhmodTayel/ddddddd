-- config-push.lua: compare-and-set of the room config snapshot (review H14, ADR-0010 amendment).
-- Not on the data plane: called by the control plane (publish / republish).
-- KEYS: 1 config (JSON string)
-- ARGV: 1 version (integer), 2 json
-- Writes only when the stored config is missing, unreadable, or has a LOWER version.
-- Returns {"OK", "1"} when written, {"OK", "0", <stored version>} when the push was a no-op.
local version = tonumber(ARGV[1])
local cur = redis.call("GET", KEYS[1])
if cur then
  local ok, doc = pcall(cjson.decode, cur)
  local sv = ok and type(doc) == "table" and tonumber(doc.version) or nil
  if sv and sv >= version then
    return { "OK", "0", tostring(sv) }
  end
end
redis.call("SET", KEYS[1], ARGV[2])
return { "OK", "1" }
