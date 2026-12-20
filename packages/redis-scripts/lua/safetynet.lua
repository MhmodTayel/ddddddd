-- safetynet.lua: controller-only, fenced. Activates/deactivates a safety-net room with hysteresis.
-- KEYS: 1 state, 2 lease, 3 inflow, 4 cohort, 5 seq
-- ARGV: 1 controllerId, 2 epoch, 3 activatePerMin, 4 deactivatePerMin, 5 deactivateAfterMin, 6 windowSec,
--       7 minuteMs (60000; tests/e2e shrink it together with windowSec)
-- Returns {"OK","transition","activated"|"deactivated"|"","inflow",n,"lowSince",ms|"0","ph",phase}.
local function fmt(n)
  return string.format("%.0f", n)
end

if redis.call("GET", KEYS[2]) ~= (ARGV[1] .. ":" .. ARGV[2]) then
  return { "FENCED" }
end
if (tonumber(redis.call("HGET", KEYS[1], "epoch")) or 0) > tonumber(ARGV[2]) then
  return { "FENCED" }
end
local phase = redis.call("HGET", KEYS[1], "phase")
if not phase then
  return { "ROOM_NOT_FOUND" }
end

local tm = redis.call("TIME")
local nowSec = tonumber(tm[1])
local now = nowSec * 1000 + math.floor(tonumber(tm[2]) / 1000)
local windowSec = tonumber(ARGV[6])

-- Sum the window; remove fields older than 2 windows (cleanup).
local all = redis.call("HGETALL", KEYS[3])
local inflow = 0
local stale = {}
for i = 1, #all, 2 do
  local sec = tonumber(string.match(all[i], ":(%d+)$"))
  if sec == nil or sec <= nowSec - 2 * windowSec then
    stale[#stale + 1] = all[i]
  elseif sec > nowSec - windowSec then
    inflow = inflow + tonumber(all[i + 1])
  end
end
for i = 1, #stale, 100 do
  redis.call("HDEL", KEYS[3], unpack(stale, i, math.min(i + 99, #stale)))
end

local transition = ""
local lowSince = tonumber(redis.call("HGET", KEYS[1], "snLowSince")) or 0
if phase == "dormant" then
  if inflow >= tonumber(ARGV[3]) then
    -- Same fields as the T0 transition: FIFO keys start immediately (cohort stays empty).
    redis.call("HSET", KEYS[1], "phase", "queue", "t0At", fmt(now), "cohortN", redis.call("ZCARD", KEYS[4]),
      "snLowSince", "0", "snActivatedAt", fmt(now))
    redis.call("HINCRBY", KEYS[1], "snActivations", 1)
    phase = "queue"
    lowSince = 0
    transition = "activated"
  end
elseif phase == "queue" then
  local st = redis.call("HMGET", KEYS[1], "cohortN", "admittedCohort", "admittedSeq")
  local waiting = ((tonumber(st[1]) or 0) - (tonumber(st[2]) or 0))
    + ((tonumber(redis.call("GET", KEYS[5])) or 0) - (tonumber(st[3]) or 0))
  if waiting <= 0 and inflow < tonumber(ARGV[4]) then
    if lowSince == 0 then
      lowSince = now
      redis.call("HSET", KEYS[1], "snLowSince", fmt(now))
    elseif now - lowSince >= tonumber(ARGV[5]) * (tonumber(ARGV[7]) or 60000) then
      redis.call("HSET", KEYS[1], "phase", "dormant", "snLowSince", "0")
      phase = "dormant"
      lowSince = 0
      transition = "deactivated"
    end
  elseif lowSince ~= 0 then
    redis.call("HSET", KEYS[1], "snLowSince", "0")
    lowSince = 0
  end
end
if transition ~= "" then
  redis.call("HINCRBY", KEYS[1], "sv", 1)
end
return { "OK", "transition", transition, "inflow", tostring(inflow), "lowSince", fmt(lowSince), "ph", phase }
