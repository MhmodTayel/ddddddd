-- consume.lua: single-use admission. KEYS: jti. ARGV: ttlMs
if redis.call("SET", KEYS[1], "1", "NX", "PX", ARGV[1]) then
  return { "OK" }
end
return { "ALREADY_USED" }
