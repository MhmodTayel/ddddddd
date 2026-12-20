-- restore.lua: DR floor. KEYS: state, seq, thetalog
-- ARGV: epoch, theta, seqHwm, margin, cohortN, admittedCohort, admittedSeq, [phase],
--       [checkpointAtMs] (review H5/H6: wall time of the checkpoint, Redis-clock ms; "" = unknown),
--       [mode] ("restore" default | "floor", review H8)
-- phase (optional): idle | pre | dormant keeps a pre-T0 room in its phase; anything else pauses it.
-- mode "floor" (H8): the room still exists but Redis is behind the checkpoint (lost writes after a
-- failover). Only the monotonic floors are applied (seq, theta, counters, sv); phase, pausedTotalMs and
-- the cohort-quantile flags are left alone, and thetalog is seeded only when theta actually moved.
local function maxField(field, given)
  local cur = tonumber(redis.call("HGET", KEYS[1], field)) or 0
  local g = tonumber(given)
  if g > cur then
    cur = g
  end
  redis.call("HSET", KEYS[1], field, string.format("%.0f", cur))
end

local floorMode = ARGV[10] == "floor"
local cpAt = tonumber(ARGV[9])
local thetaBefore = tonumber(redis.call("HGET", KEYS[1], "theta")) or 0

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
-- Review H5: the state version never goes backwards across a restore (RoomStateDoc.v ≥ checkpoint ms).
if cpAt then
  maxField("sv", cpAt)
end

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local theta = tonumber(redis.call("HGET", KEYS[1], "theta")) or 0

if floorMode then
  if theta > thetaBefore then
    -- θ was lost: seed the history so already-eligible visitors keep a window counted from now.
    local paused = tonumber(redis.call("HGET", KEYS[1], "pausedTotalMs")) or 0
    redis.call("ZADD", KEYS[3], string.format("%.0f", theta),
      string.format("%.0f", nowMs) .. ":" .. string.format("%.0f", paused))
  end
  return { "OK" }
end

local phase = ARGV[8]
if phase ~= "idle" and phase ~= "pre" and phase ~= "dormant" then
  phase = "paused"
end
redis.call("HSET", KEYS[1], "phase", phase)

-- Review H6: the outage counts as a pause. The downtime (now - checkpoint) is added to pausedTotalMs, so
-- nobody's validity window burns while the room was gone. A restored paused room also gets pausedAt = now
-- (the downtime is already counted; the operator's resume adds only the time paused after the restore).
if cpAt and nowMs > cpAt then
  redis.call("HINCRBY", KEYS[1], "pausedTotalMs", nowMs - cpAt)
end
if phase == "paused" then
  redis.call("HSET", KEYS[1], "pausedAt", string.format("%.0f", nowMs))
end

-- Review #104/H6: the θ history was lost with the room. Seed it with "θ reached at restore time" and the
-- pausedTotalMs at that moment (member "<ms>:<pausedTotalMs>"), so already-eligible visitors get a window
-- counted from the restore instead of ELIGIBILITY_EXPIRED, and the pause accounting stays consistent.
if theta > 0 then
  local paused = tonumber(redis.call("HGET", KEYS[1], "pausedTotalMs")) or 0
  redis.call("ZADD", KEYS[3], string.format("%.0f", theta),
    string.format("%.0f", nowMs) .. ":" .. string.format("%.0f", paused))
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
