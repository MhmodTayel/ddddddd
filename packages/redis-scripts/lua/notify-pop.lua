-- notify-pop.lua: pops notification opt-ins whose turn is near (controller only; not on the data plane).
-- KEYS: 1 notify (ZSET k -> qid), 2 state (only used to derive the room's key prefix)
-- ARGV: 1 horizon (integer key-space bound), 2 max (<= 500)
-- Returns {"OK", qid, uid, k, qid, uid, k, ...}. `uid` is "" when the item hash is gone (expired);
-- the entry is removed from the ZSET either way so it is never retried.
local max = math.min(tonumber(ARGV[2]) or 0, 500)
local out = { "OK" }
if max <= 0 then
  return out
end
local prefix = string.sub(KEYS[2], 1, -6) -- strip "state"
local hits = redis.call("ZRANGEBYSCORE", KEYS[1], "-inf", ARGV[1], "WITHSCORES", "LIMIT", 0, max)
for i = 1, #hits, 2 do
  local qid = hits[i]
  local uid = redis.call("HGET", prefix .. "q:" .. qid, "uid")
  redis.call("ZREM", KEYS[1], qid)
  out[#out + 1] = qid
  out[#out + 1] = uid or ""
  out[#out + 1] = hits[i + 1]
end
return out
