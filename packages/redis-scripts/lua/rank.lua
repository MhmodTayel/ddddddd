-- rank.lua: exact users ahead. KEYS: state, item, cohort, seq
local FIFO_BASE = 4503599627370496

local kStr = redis.call("HGET", KEYS[2], "k")
if not kStr then
  return { "INVALID_TICKET" }
end
local k = tonumber(kStr)
local st = redis.call("HMGET", KEYS[1], "cohortN", "admittedCohort", "admittedSeq")
local cohortN = tonumber(st[1]) or 0
local admittedCohort = tonumber(st[2]) or 0
local admittedSeq = tonumber(st[3]) or 0
local ahead
if k < FIFO_BASE then
  ahead = redis.call("ZCOUNT", KEYS[3], "-inf", "(" .. kStr) - admittedCohort
else
  ahead = (cohortN - admittedCohort) + (k - FIFO_BASE - 1 - admittedSeq)
end
if ahead < 0 then
  ahead = 0
end
return { "OK", "ahead", string.format("%.0f", ahead) }
