-- tick.lua: controller tick (fenced). See SPEC.md.
-- KEYS: state, lease, thetalog, bucket, cohort, seq
-- ARGV: controllerId, epoch, advanceN, refillTokens, bucketCap, ratePerMs, phaseCmd, maxLogEntries,
--       [autoPreAtMs, autoT0AtMs, autoEndAtMs]  (wave 2, optional, "" = off),
--       [dynOutflow]  (wave 6, optional: effective AIMD outflow per minute, persisted in the state hash; "" = unchanged)
--       [dynOutflowBase]  (wave 7, #126, optional: published outflowPerMin the AIMD start came from, stored as state field dynOutflowBase; "" = unchanged)
local FIFO_BASE = 4503599627370496

local function fmt(n)
  return string.format("%.0f", n)
end

-- Cohort size frozen at T0: the live set plus members lost in a pre-T0 restore (review #105).
local function t0CohortN()
  local base = tonumber(redis.call("HGET", KEYS[1], "cohortBase")) or 0
  return fmt(redis.call("ZCARD", KEYS[5]) + base)
end

local epoch = tonumber(ARGV[2])
if redis.call("GET", KEYS[2]) ~= (ARGV[1] .. ":" .. ARGV[2]) then
  return { "FENCED" }
end
if (tonumber(redis.call("HGET", KEYS[1], "epoch")) or 0) > epoch then
  return { "FENCED" }
end
local phase = redis.call("HGET", KEYS[1], "phase")
if not phase then
  return { "ROOM_NOT_FOUND" }
end
redis.call("HSET", KEYS[1], "epoch", ARGV[2])

local tm = redis.call("TIME")
local now = tonumber(tm[1]) * 1000 + math.floor(tonumber(tm[2]) / 1000)

-- Wave 2: automatic schedule transitions (only when no operator command). At most one per tick,
-- except idle->queue when both the pre and T0 times are due.
if ARGV[7] == "" then
  local preAt = tonumber(ARGV[9] or "")
  local t0Due = tonumber(ARGV[10] or "")
  local endAt = tonumber(ARGV[11] or "")
  local t0Reached = t0Due ~= nil and now >= t0Due
  if (phase == "idle" or phase == "pre") and t0Reached then
    redis.call("HSET", KEYS[1], "phase", "queue", "t0At", fmt(now), "cohortN", t0CohortN())
    phase = "queue"
  elseif phase == "idle" and preAt ~= nil and now >= preAt then
    redis.call("HSET", KEYS[1], "phase", "pre")
    phase = "pre"
  elseif phase ~= "post" and endAt ~= nil and now >= endAt then
    redis.call("HSET", KEYS[1], "phase", "post")
    phase = "post"
  end
end

local cmd = ARGV[7]
if cmd ~= "" then
  local bad = false
  if cmd == "pre" then
    if phase == "idle" then
      redis.call("HSET", KEYS[1], "phase", "pre")
    else
      bad = true
    end
  elseif cmd == "queue" then
    if phase == "pre" or phase == "idle" or phase == "dormant" then
      redis.call("HSET", KEYS[1], "phase", "queue", "t0At", fmt(now), "cohortN", t0CohortN())
    elseif phase == "paused" then
      local pausedAt = tonumber(redis.call("HGET", KEYS[1], "pausedAt")) or now
      redis.call("HSET", KEYS[1], "phase", "queue", "lastResumeAt", fmt(now))
      redis.call("HINCRBY", KEYS[1], "pausedTotalMs", now - pausedAt)
    else
      bad = true
    end
  elseif cmd == "pause" then
    if phase == "queue" then
      redis.call("HSET", KEYS[1], "phase", "paused", "pausedAt", fmt(now))
    else
      bad = true
    end
  elseif cmd == "resume" then
    if phase == "paused" then
      local pausedAt = tonumber(redis.call("HGET", KEYS[1], "pausedAt")) or now
      redis.call("HSET", KEYS[1], "phase", "queue", "lastResumeAt", fmt(now))
      redis.call("HINCRBY", KEYS[1], "pausedTotalMs", now - pausedAt)
    else
      bad = true
    end
  elseif cmd == "post" then
    redis.call("HSET", KEYS[1], "phase", "post")
  elseif cmd == "dormant" then
    if phase == "idle" then
      redis.call("HSET", KEYS[1], "phase", "dormant")
    else
      bad = true
    end
  elseif cmd == "idle" then
    if phase == "dormant" then
      redis.call("HSET", KEYS[1], "phase", "idle")
    else
      bad = true
    end
  else
    bad = true
  end
  if bad then
    return { "BAD_REQUEST", "reason", "transition" }
  end
  phase = redis.call("HGET", KEYS[1], "phase")
end

local advanceN = tonumber(ARGV[3]) or 0
if phase == "queue" and advanceN > 0 then
  local st = redis.call("HMGET", KEYS[1], "cohortN", "admittedCohort", "admittedSeq", "theta")
  local cohortN = tonumber(st[1]) or 0
  local admittedCohort = tonumber(st[2]) or 0
  local admittedSeq = tonumber(st[3]) or 0
  local theta = tonumber(st[4]) or 0
  local candidate = nil

  local a = math.min(advanceN, cohortN - admittedCohort)
  if a > 0 then
    admittedCohort = admittedCohort + a
    if redis.call("HGET", KEYS[1], "cohortQuantile") == "1" then
      -- Part of the cohort was lost in a restore: k is uniform, so θ = quantile (review #105).
      candidate = math.min(FIFO_BASE - 1, math.floor(admittedCohort / cohortN * FIFO_BASE))
    else
      local r = redis.call("ZRANGE", KEYS[5], admittedCohort - 1, admittedCohort - 1, "WITHSCORES")
      if r[2] then
        candidate = tonumber(r[2])
      end
    end
  else
    a = 0
  end
  local n = advanceN - a
  if n > 0 then
    local b = math.min(n, (tonumber(redis.call("GET", KEYS[6])) or 0) - admittedSeq)
    if b > 0 then
      admittedSeq = admittedSeq + b
    end
    if admittedSeq > 0 then
      candidate = FIFO_BASE + admittedSeq
    end
  end
  redis.call("HSET", KEYS[1], "admittedCohort", fmt(admittedCohort), "admittedSeq", fmt(admittedSeq))
  if candidate and candidate > theta then
    theta = candidate
    redis.call("HSET", KEYS[1], "theta", fmt(theta))
    -- Review H6: member = "<tickMs>:<pausedTotalMs>" so validity can subtract the pause time that
    -- elapsed since θ reached k (see redeem.lua). Both parts are integers.
    local pausedNow = tonumber(redis.call("HGET", KEYS[1], "pausedTotalMs")) or 0
    redis.call("ZADD", KEYS[3], fmt(theta), fmt(now) .. ":" .. fmt(pausedNow))
    redis.call("ZREMRANGEBYRANK", KEYS[3], 0, -(tonumber(ARGV[8]) + 1))
  end
end

local bk = redis.call("HMGET", KEYS[4], "tokens")
local tokens = math.min(tonumber(ARGV[5]), (tonumber(bk[1]) or 0) + tonumber(ARGV[4]))
local tokStr = string.format("%.6f", tokens)
redis.call("HSET", KEYS[4], "tokens", tokStr, "cap", ARGV[5], "refilledAt", fmt(now), "ratePerMs", ARGV[6])

if ARGV[12] and ARGV[12] ~= "" then
  redis.call("HSET", KEYS[1], "dynOutflow", ARGV[12])
end
if ARGV[13] and ARGV[13] ~= "" then
  redis.call("HSET", KEYS[1], "dynOutflowBase", ARGV[13])
end
redis.call("HSET", KEYS[1], "updatedAt", fmt(now))
redis.call("HINCRBY", KEYS[1], "sv", 1)
local out = { "OK" }
local all = redis.call("HGETALL", KEYS[1])
for i = 1, #all do
  out[#out + 1] = all[i]
end
out[#out + 1] = "tokens"
out[#out + 1] = tokStr
out[#out + 1] = "seq"
out[#out + 1] = redis.call("GET", KEYS[6]) or "0"
return out
