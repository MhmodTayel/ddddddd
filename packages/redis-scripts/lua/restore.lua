-- restore.lua: DR floor. KEYS: state, seq, thetalog
-- ARGV: epoch, theta, seqHwm, margin, cohortN, admittedCohort, admittedSeq, [phase]
-- phase (optional): idle | pre | dormant keeps a pre-T0 room in its phase; anything else pauses it.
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
local phase = ARGV[8]
if phase ~= "idle" and phase ~= "pre" and phase ~= "dormant" then
  phase = "paused"
end
redis.call("HSET", KEYS[1], "phase", phase)

-- Review #104: the θ history was lost with the room. Seed it with "θ reached at restore time" so
-- visitors already eligible get a fresh validity window (counted from resume) instead of
-- ELIGIBILITY_EXPIRED until θ next moves.
local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local theta = tonumber(redis.call("HGET", KEYS[1], "theta")) or 0
if theta > 0 then
  redis.call("ZADD", KEYS[3], string.format("%.0f", theta), string.format("%.0f", nowMs))
end

-- Review #105: the cohort set was lost too. Cohort keys are uniform in [0, 2^52), so while part of
-- the cohort is still to be admitted, tick advances θ by quantile instead of by rank. Before T0,
-- the lost members are remembered as `cohortBase` and added to ZCARD(cohort) when T0 freezes it.
local cohortN = tonumber(redis.call("HGET", KEYS[1], "cohortN")) or 0
local admittedCohort = tonumber(redis.call("HGET", KEYS[1], "admittedCohort")) or 0
if phase == "pre" or phase == "idle" then
  if cohortN > 0 then
    redis.call("HSET", KEYS[1], "cohortBase", string.format("%.0f", cohortN), "cohortQuantile", "1")
  end
elseif cohortN > admittedCohort then
  redis.call("HSET", KEYS[1], "cohortQuantile", "1")
end
return { "OK" }
