-- enqueue.lua: see SPEC.md. KEYS: state, item, cohort, seq, pow, invites, notify
-- ARGV: qid, kRand, tgt, idh, iph, itemTtlMs, powEnabled, powTtlMs,
--       inviteHash ("" = none), inviteMode ("" public | "set" | "user"), notifyUid ("" = no opt-in)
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

-- Invite-only rooms: the invite hash is single use (SREM), after dedupe so a retry needs no invite.
local inviteMode = ARGV[10] or ""
local inviteHash = ARGV[9] or ""
local invited = false
if inviteMode ~= "" then
  if inviteHash == "" then
    return { "INVITE_REQUIRED" }
  end
  if redis.call("SREM", KEYS[6], inviteHash) == 0 then
    return { "INVITE_INVALID" }
  end
  invited = true
end

if ARGV[7] == "1" then
  if not redis.call("SET", KEYS[5], "1", "NX", "PX", ARGV[8]) then
    if invited then
      redis.call("SADD", KEYS[6], inviteHash) -- atomic: nobody observed the gap
    end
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
local notifyUid = ARGV[11] or ""
if notifyUid ~= "" then
  redis.call("HSET", KEYS[2], "uid", notifyUid)
  redis.call("ZADD", KEYS[7], k, ARGV[1])
end
return { "OK", "k", k, "ph", ph, "enqAt", nowStr }
