-- ticket-status.lua: see SPEC.md. KEYS: state, item, cohort, seq, thetalog
-- ARGV: qid, validityMs
local FIFO_BASE = 4503599627370496

local item = redis.call("HMGET", KEYS[2], "k", "status")
local kStr = item[1]
if not kStr then
  return { "INVALID_TICKET" }
end
local k = tonumber(kStr)
if k < FIFO_BASE then
  local score = redis.call("ZSCORE", KEYS[3], ARGV[1])
  if not score or tonumber(score) ~= k then
    return { "INVALID_TICKET" }
  end
end

local st = redis.call("HMGET", KEYS[1], "phase", "theta", "cohortN", "admittedCohort", "admittedSeq", "lastResumeAt", "pausedTotalMs")
local phase = st[1]
if not phase then
  return { "ROOM_NOT_FOUND" }
end
local theta = tonumber(st[2]) or 0
local cohortN = tonumber(st[3]) or 0
local admittedCohort = tonumber(st[4]) or 0
local admittedSeq = tonumber(st[5]) or 0
local lastResumeAt = tonumber(st[6]) or 0
local pausedNow = tonumber(st[7]) or 0

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local ahead = ""
if k >= FIFO_BASE or (phase ~= "pre" and phase ~= "idle") then
  local a
  if k < FIFO_BASE then
    a = redis.call("ZCOUNT", KEYS[3], "-inf", "(" .. kStr) - admittedCohort
  else
    a = (cohortN - admittedCohort) + (k - FIFO_BASE - 1 - admittedSeq)
  end
  if a < 0 then
    a = 0
  end
  ahead = string.format("%.0f", a)
end

-- Review H15: a dormant (safety-net) room still honours visitors who were eligible when it went dormant.
local eligible = (phase == "queue" or phase == "paused" or phase == "dormant") and k <= theta
local eligibleUntil = ""
if eligible and phase ~= "paused" then
  local entry = redis.call("ZRANGEBYSCORE", KEYS[5], kStr, "+inf", "WITHSCORES", "LIMIT", 0, 1)
  -- Review H6: same rule as redeem.lua. Member "<tickMs>:<pausedTotalMs>": the window ends
  -- tEligible + validity + (pause time since then). Legacy member: max(tEligible, lastResumeAt) + validity.
  local tE, pausedAt = nil, nil
  if #entry > 0 then
    tE, pausedAt = string.match(entry[1], "^(%d+):(%d+)$")
  end
  local until_
  if tE then
    until_ = tonumber(tE) + tonumber(ARGV[2]) + (pausedNow - tonumber(pausedAt))
  else
    local legacy = 0
    if #entry > 0 then
      legacy = tonumber(entry[1])
    end
    until_ = math.max(legacy, lastResumeAt) + tonumber(ARGV[2])
  end
  eligibleUntil = string.format("%.0f", until_)
end

return {
  "OK",
  "status", item[2] or "waiting",
  "k", kStr,
  "ahead", ahead,
  "eligible", eligible and "1" or "0",
  "eligibleUntil", eligibleUntil,
  "now", string.format("%.0f", nowMs),
}
