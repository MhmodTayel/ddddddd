-- enqueue.lua: see SPEC.md. KEYS: state, item, cohort, seq, pow
-- ARGV: qid, kRand, tgt, idh, iph, itemTtlMs, powEnabled, powTtlMs
local FIFO_BASE = 4503599627370496

local phase = redis.call("HGET", KEYS[1], "phase")
if not phase then
  return { "ROOM_NOT_FOUND" }
end
if phase == "post" then
  return { "ROOM_ENDED" }
end
if phase == "idle" or phase == "dormant" then
  return { "ROOM_NOT_OPEN" }
end

local existing = redis.call("HMGET", KEYS[2], "k", "ph", "enqAt")
if existing[1] then
  return { "ALREADY_IN_QUEUE", "k", existing[1], "ph", existing[2], "enqAt", existing[3] }
end

if ARGV[7] == "1" then
  if not redis.call("SET", KEYS[5], "1", "NX", "PX", ARGV[8]) then
    return { "CHALLENGE_FAILED" }
  end
end

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local nowStr = string.format("%.0f", nowMs)

local k, ph
if phase == "pre" then
  k = string.format("%.0f", tonumber(ARGV[2]))
  redis.call("ZADD", KEYS[3], k, ARGV[1])
  ph = "pre"
else
  local seq = redis.call("INCR", KEYS[4])
  k = string.format("%.0f", FIFO_BASE + seq)
  ph = "q"
end

redis.call("HSET", KEYS[2], "k", k, "ph", ph, "enqAt", nowStr, "status", "waiting", "redirects", "0", "tgt", ARGV[3])
if ARGV[4] ~= "" then
  redis.call("HSET", KEYS[2], "idh", ARGV[4])
end
if ARGV[5] ~= "" then
  redis.call("HSET", KEYS[2], "iph", ARGV[5])
end
redis.call("PEXPIRE", KEYS[2], ARGV[6])
return { "OK", "k", k, "ph", ph, "enqAt", nowStr }
