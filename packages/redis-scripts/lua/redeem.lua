-- redeem.lua: see SPEC.md. KEYS: state, item, cohort, thetalog, bucket, active
-- ARGV: qid, ticketK, validityMs, maxRedirects, rebuildTtlMs ("" = no rebuild), tgt,
--       cap ("" = no cap), sessionMs (fixed session length, used with cap),
--       [enqAtMs] (wave 7, #124: ticket enqueue time in epoch ms, set on a rebuilt item; "" = none),
--       [outcomesMaxLen] (review H11: approximate MAXLEN of the outcomes stream; default 100000)
-- KEYS[7] (review H11): outcomes stream, XADDed on the first redeem of an item.
local FIFO_BASE = 4503599627370496

local phase = redis.call("HGET", KEYS[1], "phase")
if not phase then
  return { "ROOM_NOT_FOUND" }
end
if phase == "paused" then
  return { "ROOM_PAUSED" }
end
if phase == "post" then
  return { "ROOM_ENDED" }
end
-- Review H15: a safety-net room that went dormant still honours visitors who were already eligible
-- (k <= theta and still valid, checked below); everyone else is NOT_YET_ELIGIBLE as before.
if phase ~= "queue" and phase ~= "dormant" then
  return { "NOT_YET_ELIGIBLE" }
end

local item = redis.call("HMGET", KEYS[2], "k", "status", "redirects")
local kStr = item[1]
if not kStr then
  -- Rebuild from the signed ticket (doc 60 §1.2): the API verified the ticket signature and expiry,
  -- so a missing item means it was lost (failover before replication, or a wiped instance).
  if ARGV[5] == nil or ARGV[5] == "" or ARGV[2] == "" then
    return { "INVALID_TICKET" }
  end
  local rk = tonumber(ARGV[2])
  local ph = "q"
  if rk < FIFO_BASE then
    ph = "pre"
    redis.call("ZADD", KEYS[3], "NX", rk, ARGV[1])
  end
  redis.call("HSET", KEYS[2], "k", ARGV[2], "ph", ph, "status", "waiting", "redirects", "0", "tgt", ARGV[6] or "", "rebuilt", "1")
  if ARGV[9] and ARGV[9] ~= "" then
    redis.call("HSET", KEYS[2], "enqAt", ARGV[9])
  end
  redis.call("PEXPIRE", KEYS[2], ARGV[5])
  redis.call("HINCRBY", KEYS[1], "rebuilt", 1)
  item = { ARGV[2], "waiting", "0" }
  kStr = ARGV[2]
end
local k = tonumber(kStr)
if ARGV[2] ~= "" and tonumber(ARGV[2]) ~= k then
  return { "INVALID_TICKET" }
end
if k < FIFO_BASE then
  local score = redis.call("ZSCORE", KEYS[3], ARGV[1])
  if not score or tonumber(score) ~= k then
    return { "INVALID_TICKET" }
  end
end

local status = item[2]
if status == "cancelled" then
  return { "CANCELLED" }
end
if status == "blocked" then
  return { "BLOCKED_BY_RULE" }
end
if status == "completed" then
  return { "ALREADY_USED" }
end

local st = redis.call("HMGET", KEYS[1], "theta", "lastResumeAt", "pausedTotalMs")
local theta = tonumber(st[1]) or 0
if k > theta then
  return { "NOT_YET_ELIGIBLE", "theta", string.format("%.0f", theta) }
end

local t = redis.call("TIME")
local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

local entry = redis.call("ZRANGEBYSCORE", KEYS[4], kStr, "+inf", "WITHSCORES", "LIMIT", 0, 1)
if #entry == 0 then
  return { "ELIGIBILITY_EXPIRED" }
end
-- Review H6: validity counts elapsed queue time minus time spent paused since θ reached k:
--   elapsed = (now - tEligible) - (pausedTotalMs_now - pausedTotalMs_at_tEligible)
-- The thetalog member is "<tickMs>:<pausedTotalMs>". A legacy member (just "<tickMs>") has no paused
-- total, so it keeps the old rule: now - max(tEligible, lastResumeAt).
local tEligible, pausedAt = string.match(entry[1], "^(%d+):(%d+)$")
local elapsed
if tEligible then
  elapsed = (nowMs - tonumber(tEligible)) - ((tonumber(st[3]) or 0) - tonumber(pausedAt))
else
  elapsed = nowMs - math.max(tonumber(entry[1]), tonumber(st[2]) or 0)
end
if elapsed > tonumber(ARGV[3]) then
  return { "ELIGIBILITY_EXPIRED" }
end

local redirects = tonumber(item[3]) or 0
if redirects >= tonumber(ARGV[4]) then
  return { "MAX_REDIRECTS" }
end

-- Concurrency cap (fixed sessions): expire finished sessions, then refuse while full. The bucket is
-- untouched. A qid that already holds a live session (repeat redeem) is not counted against itself.
local cap = tonumber(ARGV[7])
if cap and cap > 0 then
  local sessionMs = tonumber(ARGV[8]) or 0
  redis.call("ZREMRANGEBYSCORE", KEYS[6], "-inf", "(" .. string.format("%.0f", nowMs - sessionMs))
  if not redis.call("ZSCORE", KEYS[6], ARGV[1]) and redis.call("ZCARD", KEYS[6]) >= cap then
    local oldest = redis.call("ZRANGE", KEYS[6], 0, 0, "WITHSCORES")
    local retry = 1000
    if oldest[2] then
      retry = math.max(1, math.ceil(tonumber(oldest[2]) + sessionMs - nowMs))
    end
    return { "RATE_LIMITED", "retryAfterMs", string.format("%.0f", retry) }
  end
end

local tokens = tonumber(redis.call("HGET", KEYS[5], "tokens")) or 0
if tokens < 1 then
  local rate = tonumber(redis.call("HGET", KEYS[5], "ratePerMs")) or 0
  local retry = 1000
  if rate > 0 then
    retry = math.ceil((1 - tokens) / rate)
  end
  return { "RATE_LIMITED", "retryAfterMs", string.format("%.0f", retry) }
end
redis.call("HINCRBYFLOAT", KEYS[5], "tokens", -1)

local n = redis.call("HINCRBY", KEYS[2], "redirects", 1)
local first = 0
if status == "waiting" then
  redis.call("HSET", KEYS[2], "status", "redeemed")
  redis.call("HINCRBY", KEYS[1], "redeemed", 1)
  first = 1
  -- Review H11: durable outcome record on the room's own instance; the flow controller drains it to
  -- PostgreSQL (queue_item_outcome, idempotent). Capped so a stalled drain cannot fill memory.
  redis.call("XADD", KEYS[7], "MAXLEN", "~", tonumber(ARGV[10]) or 100000, "*",
    "qid", ARGV[1], "status", "redeemed", "redirects", tostring(n), "at", string.format("%.0f", nowMs))
end
if cap and cap > 0 then
  redis.call("ZADD", KEYS[6], "NX", string.format("%.0f", nowMs), ARGV[1])
end
return { "OK", "k", kStr, "redirects", tostring(n), "first", tostring(first) }
