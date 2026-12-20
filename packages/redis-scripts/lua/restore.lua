-- restore.lua: DR floor. KEYS: state, seq
-- ARGV: epoch, theta, seqHwm, margin, cohortN, admittedCohort, admittedSeq
local function maxField(field, given)
  local cur = tonumber(redis.call("HGET", KEYS[1], field)) or 0
  local g = tonumber(given)
  if g > cur then
    cur = g
  end
  redis.call("HSET", KEYS[1], field, string.format("%.0f", cur))
end

local seq = tonumber(redis.call("GET", KEYS[2])) or 0
local floor = tonumber(ARGV[3]) + tonumber(ARGV[4])
if floor > seq then
  seq = floor
end
redis.call("SET", KEYS[2], string.format("%.0f", seq))
maxField("epoch", ARGV[1])
maxField("theta", ARGV[2])
maxField("cohortN", ARGV[5])
maxField("admittedCohort", ARGV[6])
maxField("admittedSeq", ARGV[7])
redis.call("HSET", KEYS[1], "phase", "paused")
return { "OK" }
