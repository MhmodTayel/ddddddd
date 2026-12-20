# 04 — Primary-Source Transcripts and Documents: Verification Pass

Date of research: 2026-12-20. Scope: read primary sources **in full** (via `curl` through the session proxy). Earlier reports (R3 = `research/03-infrastructure-and-comparable-designs.md`, R10 = `10-queue-it-architecture-reconstruction.md`) relied on search snippets. This file verifies, corrects and deepens them.

**Labels**
- **CONFIRMED-DOC**: stated by Queue-it staff or Queue-it documents (podcast transcripts, white paper, blog, FAQ, cookie statement, API spec).
- **THIRD-PARTY**: non-Queue-it source (Cloudflare, AWS host commentary, etc.).
- **INFERRED**: my reasoning.

**Caveats**
- All podcast transcripts are auto-generated and say so on the page ("This transcript was automatically generated" / "generated using AI and may contain errors"). Obvious mis-transcriptions are noted in brackets, e.g. "pooling" = polling, "VAF" = WAF, "threat" = thread, "hash get warm" = cache gets warm.
- Timestamps `[hh:mm:ss]` are from the SE Radio transcript. The Smooth Scaling transcripts have no timestamps; they are quoted by speaker.
- Raw downloads are in `/tmp/claude-0/s/433415996857/scratchpad/web/` (untrusted data; not committed).

---

## Source inventory (all fetched and read in full unless noted)

| ID | Source | URL | Status |
|---|---|---|---|
| P1 | SE Radio 700, Mojtaba (Moji) Sarooghi with Jeremy Jung, 23 Dec 2025 (transcript on page) | https://se-radio.net/2025/12/se-radio-700-mojtaba-sarooghi-on-waiting-rooms-for-high-traffic-events/ | Read in full |
| P2 | Smooth Scaling ep017, Sarooghi, "Queue-it's Virtual Waiting Room System Design" | https://queue-it.com/smooth-scaling-podcast/ep017-virtual-waiting-room-architecture/ | Read in full |
| P3 | ep002, Sarooghi, "Simple is Scalable" | https://queue-it.com/smooth-scaling-podcast/ep002-simple-is-scalable/ | Read in full |
| P4 | ep001, Martin Larsen, "Design for Failure" | https://queue-it.com/smooth-scaling-podcast/ep001-design-for-failure/ | Read in full |
| P5 | ep023, Zaigham Sarfaraz and Šimon Bučko, "Autoscaling in Production" | https://queue-it.com/smooth-scaling-podcast/ep023-autoscaling-in-production/ | Read in full |
| P6 | ep006, Martin Nørskov Jensen, "Cost of Scaling for Peak Demand" | https://queue-it.com/smooth-scaling-podcast/ep006-costs-of-scaling-for-peak-traffic/ | Read in full |
| P7 | ep004, Karen Risvig, "Designing features for scale" | https://queue-it.com/smooth-scaling-podcast/ep004-designing-features-for-scale/ | Read in full |
| P8 | ep003, Yam Shal-Bar (RadView; external guest), "Load Testing" | https://queue-it.com/smooth-scaling-podcast/ep003-load-testing/ | Read in full; little Queue-it-specific content |
| P9 | Other Queue-it-staff episodes: ep008 (Usman Mir), ep010 (Praveen Thakur), ep013 (Martin Larsen + Akamai), ep015 (Gabor Sivók), ep021 (CTPO Hans Skovgaard), ep028 (Sarooghi + AWS), ep030 (Morten Holm et al.), ep031 (Morten Holm) | `https://queue-it.com/smooth-scaling-podcast/ep0NN-…/` (full list from https://queue-it.com/sitemap.xml) | Keyword-scanned; relevant passages read |
| P10 | High Availability White Paper, dated "24 Sep 2026", 12 pages | https://queue-it.com/media/vm3ol1li/queue-it-high-availability-white-paper.pdf | Read in full (pdftotext) |
| P11 | Blog "Security, privacy & availability FAQs" (updated 16 Sep 2026) | https://queue-it.com/blog/security-privacy-availability-faqs/ | Read in full |
| P12 | Blog "How to Design for Failure AND Success" (Martin Larsen; 2015, updated) | https://queue-it.com/blog/design-for-failure-developer-perspective/ | Read in full |
| P13 | Cookie statement for end users (updated 6 Feb 2026) | https://queue-it.com/cookie-statement-user/ | Read in full |
| P14 | "How Queue-it works" (developers) | https://queue-it.com/developers/how-queue-it-works | Read in full |
| P15 | Blog "Rate-based queuing vs one-in-one-out" | https://queue-it.com/blog/rate-based-queuing/ | Read in full |
| P16 | Blog "Why FIFO isn't (always) the answer" | https://queue-it.com/blog/first-in-first-out-randomization | Read in full |
| P17 | AWS APN blog (19 Feb 2026; authors include Martin Larsen and Mojtaba Sarooghi) | https://aws.amazon.com/blogs/apn/how-to-manage-peak-traffic-on-aws-using-queue-its-virtual-waiting-room | Read in full |
| P18 | REST API overview page | https://queue-it.com/developers/rest-api/ | Read in full |
| P19 | API "Security & Data" page | https://api2.queue-it.net/SecurityAndData | Read in full |
| P20 | API v2 OpenAPI spec (66 operations, 77 schemas), referenced by the Swagger UI's `index.js` | https://api2.queue-it.net/swagger/v2/swagger.json (UI: https://api2.queue-it.net/swagger/index.html) | Paths and key schemas extracted |
| C1 | Cloudflare "How Waiting Room queues" (2023) | https://blog.cloudflare.com/how-waiting-room-queues/ | Key sections read |
| C2 | Cloudflare "Building Waiting Room on Workers and Durable Objects" (2021) | https://blog.cloudflare.com/building-waiting-room-on-workers-and-durable-objects/ | Key sections read |

Not reachable: the Smooth Scaling RSS feed (feeds.transistor.fm) was blocked by the proxy (HTTP 403). The episode list came from queue-it.com/sitemap.xml instead.

---

## P1 — SE Radio 700 (Sarooghi): the highest-value source

### P1.1 Product scenarios
- Two modes: the **"opening scenario"** (a scheduled waiting room that starts at a set time) and **"24/7 protection … or we call it safety nets in the old name"** [00:02:14]. "From the technical perspective, both of them are the same, almost just the opening is different" [00:04:46]. **CONFIRMED-DOC**

### P1.2 Visitor flow, Queue ID vs queue number, randomization
- The connector runs "on the Edge … we call it Edge worker" or on the origin ("PHP server, .NET server or Java server"). It checks the "request context … cookie header or all the other information" [00:05:20].
- **A Queue ID is issued on arrival, even before opening; the queue number comes later.** "you get a QID as your queue ID means that you have that ticket and you are waiting with the other one. Still the waiting room is not open" [00:06:14]. "The time that the door wants to open we do a raffle, or we randomize based on a specific algorithm and then to each queue ID we give a queue number which gives you a place on the waiting room" [00:07:10]. **CONFIRMED-DOC**. This establishes two distinct identifiers: the **Queue ID** (identity, issued at entry) and the **queue number** (position, assigned at randomization or on FIFO arrival).
- **Polling:** "this page that is generated there is a pooling [polling] mechanism … give me what is my place in the waiting room" [00:07:10].
- **Wait-time estimate:** "based on your place in the queue and based on the outflow number, we can calculate and show approximately when is your turn … Somebody might leave the waiting room so there is a no show and then this number will be calculated" [00:07:58]. **CONFIRMED-DOC**
- **Token out:** "we redirect back to the customer website with a specific token that is hashed by us" [00:07:58].
- **Token in:** "we send another token from the customer website to Queue-it and that token is hashed by our connector … So, there is a token in and there is a token out" [00:09:45]. Invite-only: "every key can get just one queue ID" [00:09:45]. **CONFIRMED-DOC** (matches the enqueue-token/key features in R1/R2).
- Origin-side connector cost: "the first hit is not touching any database … it is protected, issue a token, redirect to the queue" [00:11:18].
- Edge connector languages: "when we are talking about the Edge ones, it is mainly JavaScript. Now also we are seeing little bit of the vast part as well also getting popular" [00:15:00]. ("vast" is probably **Wasm**; INFERRED.) Named platforms: Fastly, Akamai, Cloudflare, CloudFront.

### P1.3 Visitor-facing services, scale, AWS layering
- "We use CDN to have these static resources … we have a valve [WAF] in front of our services … We call those services **visitor facing services** … small microservices … highly reliable … they're the main part that will respond to the visitor request that can be couple of million per minute. I'm talking about **50 million, 60 million, a hundred million during the peak time**, which maybe not all real users, maybe 90% could be bots" [00:16:17]. **CONFIRMED-DOC**
- Three jobs of these services: "First, we need to **assign a queue number** … give them a queue IDs. Then we need to **render a page**, customize that page and then also we need to **update the information**" [00:17:34].
- Layering: "we have CDN, we have that [WAF] and then we have **application load balancer**. Application load balancer get the request and **based on the path of that request we are directing those requests with different services** … on the specific path that says API capture [captcha], we kind of choose the target" [00:18:20]. This is ALB **path-based routing to per-microservice target groups**. **CONFIRMED-DOC**
- Autoscaling signals: "CPU response time or number of requests … CPU usage is high … we can automatically scale the backend" [00:18:20].

### P1.4 Storage: in-memory cache, DynamoDB, cookies
- "we are using as you mentioned **in memory** for some stuff that is more like a local or I need a really, really fast one. We are talking about couple of milliseconds but also, we are **heavily using DynamoDB** … hundred or **200 KTPS**" [00:19:24]. **CONFIRMED-DOC**
- The waiting-room record (Queue ID, place in line) is in DynamoDB: "That's correct. As the backend but also, we use the **cookies** as well … on the client side we have some information stored. Again, we do validation on that one … after the cache is hitting, it'll be a Dynamo" [00:20:24]. **CONFIRMED-DOC**
- On caching: "Dynamo itself in most of the cases can handle this traffic … when you have a cache then you need to be careful about the cache's is stale … **in our system is 50/50 whenever we can we use that cache but if it's not possible Dynamo will handle** … we can directly use Dynamo" [00:20:58]. **CONFIRMED-DOC**

### P1.5 Languages and runtime
- "Our back end is … **95% is C#, in .Net**" [00:22:34]; "it is the **.Net core** that is hosted … on **Linux servers**" [00:24:14]. **CONFIRMED-DOC**

### P1.6 Outflow and admission: "open window", flow managers, coordination
This is the most important new material. **All CONFIRMED-DOC**, with interpretation marked.
- There are two service groups. One "group of services that's … tracking the user place in the waiting room rendering that one. And there is couple of services that do the calculation of the waiting room itself. How many people should be redirected right now" [00:22:34].
- The **queue-number window model is confirmed**: "we are promising to redirect X per minute and then **from number hundred to hundred plus X should be redirected in the next minute**. However, in reality those hundred plus hundred X might not be ready … Because a visitor is looking at another tab or closes his phone. We want to get that flow" [00:22:34].
- **Adaptive window (no-show compensation):** "we call that one **open window** means that the window that we can redirect — we don't open it is imagine that the outflow is X, we don't say that open window is fixed X, we say **it might go to 2X because there are not enough people to get redirected in the previous minute**. So, there is some kind of calculation on that one **based on the historic data**" [00:23:30].
- **Flow managers are multiple, load-balanced and scalable:** "user facing, for example, Captcha management, or the flow managers … those services, we call them **flow managers**, all of them are behind load balancer; means that we have couple of them and based on the scenario they can scale" [00:24:42].
- **Two coordination patterns are in production** [00:24:42]:
  1. **Shared row:** "sharing the same storage that could be in cache or Dynamo … they look at the specific row … every of these services will say that okay, I received this amount of requests for redirect, the other one says that I received this amount, and they put on the same row and then **one of the ones say that for next minute we will going to redirect this amount**."
  2. **Broadcast plus local compute:** "the server talks to each other through … **SNS** in AWS … okay, I received this, I received this, what I should do, and then **everybody gets locally calculate based on the all the information**. So, point to point messaging or a central storage." And: "like a message bus … you update that one and it will update to all the nodes" [00:25:55].
- INFERRED (H): pattern 1 is an aggregation row per waiting room (per-node counters) with one node acting as decider. That could be a designated or elected leader, or simply whichever node holds the tick. The election mechanism is **not stated**. Pattern 2 is a gossip-like SNS fan-out in which every node runs the same deterministic computation on the same inputs.

### P1.7 Why eventual consistency works (reasoning now retrieved)
- "wow, you don't need to have the full transaction whenever you write. I said for sure we don't because I need to support a **hundred thousand requests per second** … We don't need to have all the nodes know exactly at this specific point what is happening because we have this tolerance, okay **one node is behind one second**, then the 500 millisecond they can get updated after a second" [00:26:20]. **CONFIRMED-DOC**
- "doing **back off from the client** … tolerance of consistency, tolerance of time, now for a human beings 50 milliseconds and a hundred millisecond is not a big factor" [00:27:18].
- "if we are one second behind or one second ahead does not change anything but on the ticket part you cannot be like that" [00:28:43]. The waiting room only meters entry; inventory correctness stays with the customer's system. **CONFIRMED-DOC**

### P1.8 Bots
- Layers named: invite-only ("sign a ticket for them"), partner signals ("Akamai bot" = Hype Event Protection), CAPTCHA, "**machine capture** [captcha] … make it expensive for the bot" (= Proof-of-Work; INFERRED), and "**traffic access rules**" (e.g. by IP) [00:30:03–00:31:43]. **CONFIRMED-DOC**
- "in a specific business there is **more than 98%** of a scalper or bad activity … how many got the queue ID … and then how many of them we blocked" [00:31:43]. **CONFIRMED-DOC**
- Own heuristics: "we know this endpoint should not be more than this amount of requests or the request comes should have this payload"; "**dynamic evaluation** that you send a new version and then you change something there. The bots need to adapt … if they are sending the old payload, you understand that this is not a real user" [00:35:25]. Also "a specific endpoint for a specific session cannot have more than five" [00:36:45]. **CONFIRMED-DOC**
- Partner integration model: "we provide the environment for the partner, they will give us signal for blocking" [00:37:46].
- The queue itself is an anti-bot tool because it converts a transaction into a journey: "it gives … the bot protection providers … enough time to recognize who is good and who is bad. It's not any more transactional now" [00:32:51].

### P1.9 Recommended customer pattern
- "put the **high outflow** for all the other products [24/7 protection] … and then put the **lower outflow** for a specific product" with randomization and CAPTCHA [00:45:34]. **CONFIRMED-DOC**

### P1.10 The incident (cause, response, fix): previously unknown
**All CONFIRMED-DOC** unless marked.
- **Principles stated first:** "Simplicity is really important … don't do a lot of IO, don't call the database if you cannot call the database, do a load test … we are designing some part that's possible to **move the infrastructure across different logical boundaries**" [00:47:18].
- **Trigger:** a huge spike or DDoS: "the service behind that one is getting huge DDoS attack and that endpoint, that IPs or load balancer even cannot stay alive … the TLS handshake will crash" [00:48:21]. Scale: "imagine that the traffic goes from **hundred thousand to hundred million**" (per minute, from the context at [00:57:47]) [00:50:01]. The traffic was mostly bots [01:05:52].
- **Normal capacity posture:** "usually our system is **over provision** and it can handle, I don't know, **10X** factor and then you're scaling … take **1, 2, 3 minutes** to come up servers" [00:50:01].
- **Root cause: a cold-start cache warm-up plus thread starvation.** New instances had to load an in-memory cache of **visitor trust scores** used for bot protection: "How much visitor session are trustable? … For the bot protection. You create this cache … We would fetch this information inside the servers … it would take something like **one minute or two minutes** to be able to warm that one up … when we would add a new server, it would take **three minutes** for that server to be able to serve the responses" [00:51:48–00:52:46]. "That request to getting the data plus the request of answering means that we were having a **threat [thread] acceleration** [exhaustion]. … all my threats were answering the request coming. There was no threat to getting the answer from that's a storage part" [00:54:23]. New servers therefore died while warming up, so autoscaling could never catch up.
- **Mitigation during the incident:**
  - "we redirect the traffic to the new environment, totally create a new environment with, imagine that **hundred servers** and when they are in a stable situation, we point the traffic to that environment" [00:51:01].
  - "we brought them up **without adding them behind this huge traffic and the load balancer** … they came up three minutes, the data was on the servers, then we pointed the traffic to those" [00:52:46].
  - "until our VAF [WAF] and we update the VAF, we pointed the whole traffic to somewhere else, the good traffic. So, the bad traffic was hitting somewhere" [00:48:21].
  - "We had design system in a way that you can **diverge the traffic to another environment**" [00:57:47].
- **Detection and response:** on-call "dev duty" with phone alarms. Alarms on **LB requests per minute** (a jump from about 100k to about 100M per minute flags abnormal traffic), **response time** and **5xx**. An incident room, an incident manager informing stakeholders, platform people on the LB, and a colleague bringing up the "backup environment with warmup server" [00:56:59–00:57:47].
- **Impact:** "**30 or 40 minutes** … to put system totally on the healthy scenario." "we had some user that they saw 5Xs, in the **first five minutes**." Requests that hit unhealthy instances failed; others succeeded. Other cells were partly affected: "it might affect the other cells as well" [00:57:47, 00:59:39, 01:00:31].
- **Client-side graceful degradation (already in place):** when the server cannot answer, the queue-page JavaScript says "wait more" and keeps showing the last data: "I'm showing this you are number 100, but I should show you are number 98. This is not a big deal" [00:59:39–01:00:31].
- **Permanent fix (design change):** "if you don't have information about this score, maybe it's not really important on the first request. Just wait and make that decision maybe on the 10th request until gradually you got the data … you can answer the client and little bit say that, okay, I don't have a data, sorry, wait for me" [00:54:58]. In other words, **non-blocking lazy cache warm-up with degraded decisions**, not blocking on warm-up.
- **Lessons stated:**
  - "the first request needs to go for example from a **CDN, that that does never fail**. So even if I'm not returning a response, maybe I just show them, please wait … **Never show the failure. If you can recover in a short time**" [01:02:46].
  - **The queue fails closed for ordering, not open:** "we don't for example, redirect them without the turn … if I'm waiting like 25 minutes, okay, I can wait 26 minutes" ("business tolerance") [01:04:37]. This contrasts with the connector's fail-open for the *non-queue* path (R10 §1.2).
  - Isolation: "isolate this specific one, do not mess the other one. And then in this one, try to isolate the bad with the good one" [01:05:52].

---

## P2 — Smooth Scaling ep017 (Sarooghi): system design

- **Flow-manager tick is about 10 seconds; nodes report recent counts** (all CONFIRMED-DOC):
  - "we're using a database that's pretty fast, like Dynamo, to allow different nodes — you could say the **waiting room flow managers** — to communicate with each other. They report: '**I've received this number of requests in the last minute,' or last 10 seconds, or last second**. And then, based on how the outflow is set up, when all the nodes get this information, they make a decision — **what should happen in the next 10 seconds? How many should we redirect?**"
  - "we call it **open window**, which means **which queue numbers are allowed to get redirected in the next 10 seconds**, or whatever that interval is."
  - "one part of the system uses NoSQL Dynamo, and another part of the system can **send messages between nodes**."
  - "If the customer says, 'My outflow is 500 per minute' … in our system we try to keep it at 500 per minute" (the no-show problem again).
- **FIFO at scale is hard:** "tens of millions [requests per minute] … what counts as a DDoS attack for some businesses is just daily business for us." Estimating wait time depends on "how many times per second you do a database lookup, how you do your caching system … how much TTL the cache has." **CONFIRMED-DOC**
- **Token:** "We'll carry back what was their queue ID, and also the time of the redirect, and some other information. And we do a hashing of that information … the Queue-it token." Verification "could be **stateful or stateless** … Or it can communicate with us in a more stateful manner — asking, was it the same visitor or not?" "we have both **static verification and also dynamic verification**." **CONFIRMED-DOC** (matches the connector's HMAC check plus the server-side Verify Action in R1/R2.)
- **Safety Net:** the customer sets "this is what I can handle" in GO; "the **connector will do its logic … to understand how many requests, how many active visitors you have** … then the queue will be activated automatically." **CONFIRMED-DOC** (the wording is loose; the exact measuring point is still not specified).
- **AWS services named:** "Application Load Balancer … **EC2** instances as compute … **ECS** as kind of a Kubernetes or Fargate-style container hosting orchestration … **SQS** … **SNS** … **DynamoDB** … **CloudFront** … **Lambdas** … a connector on **Lambda@Edge** — it's not part of the heart of the queue engine … **WAF** … **Athena**." **CONFIRMED-DOC** (Athena is new.)
- "we are also using WAF in AWS when we need it. But at the same time, we have **our own protection related to how many requests we get**."
- **Roadmap:** "cloud-agnostic or multi-cloud … **Kubernetes** helps us"; "transition from managed to unmanaged to open source"; "**Bring Your Own Proxy** … customers are able to set up their proxy in front of the waiting room"; "research into how much we can leverage more on the **Edge, related to the queue core, not just the connector**." **CONFIRMED-DOC**
- Client-side-only (JS) integration was the original model and is bypassable; server-side or edge is the recommended "base".

## P3 — ep002 "Simple is Scalable" (Sarooghi)
- **CAP:** "Usually, when you want a scalable system, people go for availability and network partitioning. So they let consistency go and the system becomes eventually consistent." **CONFIRMED-DOC**
- Design rules: no state on the server; "what if we put some stuff on the client side? What if we **hash the data**?"; "don't have too many background calls … get the request, do your logic, respond back"; "don't block the request"; "always do load testing." **CONFIRMED-DOC**
- **In-process cache over a remote cache:** "I could call another service to read from a cache or a database, but I could also use an **in-memory cache in my service** … from a scalability point of view, I'm keeping my service less dependent on others." **CONFIRMED-DOC**
- **Architecture fact:** the engine "handling the logic around how a waiting room or queue should behave" was **split from the presentation layer ("custom theme")** into two separately deployable modules. Then "We used a **third-party tool to manage flags** … that service wasn't responding fast enough … We built the flag handling into the service itself." A load test caught it; the project slipped by about a month. **CONFIRMED-DOC**
- "We're actively working on building systems that are **distributed across data centers**." **CONFIRMED-DOC**
- Company size: about 10–15 people when he joined about 10 years ago; about 200 now.

## P4 — ep001 "Design for Failure" (Martin Larsen)
- **Polling interval (previously unknown):** "we've built a mechanism where we **ask end users to reduce how often they poll us**. For example, if they normally check their status **every 30 seconds**, we might ask them to switch to polling **every five minutes**." **CONFIRMED-DOC** (an example, but strongly indicative of a ~30 s default).
- Traffic shape: "a **100x increase within just a few minutes**"; "Within minutes, you can increase capacity **tenfold**"; the worst case is hitting 100% CPU before scaling catches up. **CONFIRMED-DOC**
- **Deployment by partitions:** "We deploy changes to what we call '**partitions**' — essentially logical groupings of customers … we can either roll it back or **move those customers to a different, healthy partition**." **CONFIRMED-DOC**
- History: early AWS ("SimpleDB, and I think S3") meant "we even built a **peer-to-peer protocol** into the system." **CONFIRMED-DOC**
- **Sequential numbering is centralized (important):** "we're about to **replace one of our databases** with another alternative … what if we had a total database crash? … One of the challenges is that we use **consecutive ordering** in our queue — so user number one, two, three … Because keeping that ordering in a distributed system is actually very hard. **It centralizes responsibility in one component** … Can we run the waiting room without this numbering?" **CONFIRMED-DOC**
- Data-center failure: "I've never seen an AWS data center go down completely … Replicating data across regions, maintaining hot backups — all of that is expensive … it becomes a cost-benefit analysis." This suggests **no hot cross-region replication of queue state**. INFERRED (M).

## P5 — ep023 "Autoscaling in Production" (Sarfaraz, Bučko)
- **Second incident: iPhone launch, about 3 years ago (about 2023).** "we did do some prep work in advance, like we did do vertical scaling, but for the most part, we were relying on auto scaling … at one moment there was zero traffic and the next second there was like **one million people in the queue** … servers also require some time to be ready … it took around **three to four minutes** … end users in the queue … saw error messages." **CONFIRMED-DOC**
- **Pre-scale process:** "we have some contracts with our customers, and then we have defined our own **thresholds** … When customers expect the traffic more than that threshold, they are supposed to **pre-inform us** … prescaling, which is a combination of both **vertical scaling** and then a little bit of reliance on autoscaling." **CONFIRMED-DOC**
- **ALB pre-warming:** "you can sometimes even ask [AWS] for it to be **warm up** … you might need to also ask AWS to pre-warm it." **CONFIRMED-DOC**
- "completely relying on these serverless Azure functions or Lambda functions or **DynamoDB** … and we want them to scale sort of backfires … we sort of hit the threshold." **CONFIRMED-DOC**. Managed-service throughput limits have bitten them.
- Scale slowly down as well as quickly up; avoid sticky sessions; externalize session state.

## P6 — ep006 (Martin Nørskov Jensen, Head of Engineering)
- "adding servers to a web farm … is done in minutes … **caches, for example, which needs to be scaled up and prepared**." "Autoscaling is necessary but not sufficient" (the host's paraphrase, endorsed). **CONFIRMED-DOC**

## P7 — ep004 (Karen Risvig, Head of Product)
- **Async write buffering for non-urgent data:** "instead of writing everything directly, maybe we send everything into a **message queue** … a place where we can introduce a bit of latency"; survey answers "if it takes two minutes to update, that's fine." By contrast, **Traffic Insights** needs instant data "to block [an IP] in real time." **CONFIRMED-DOC**
- The admin tool has "about **3,000 users per month**". Correctness matters more than scale on the control plane. **CONFIRMED-DOC**
- Mentions "stampede protection" as a technique for APIs exposed to the waiting room.

## P8 — ep003 (RadView, external)
- No Queue-it internals. The host notes that Queue-it shares its own load-test results with customers, and that outflow ≠ transactions per minute.

## P9 — Other Queue-it-staff episodes (relevant passages only)
- **ep030 (Morten Holm, Group PM):** "a recent event, we had **19 million requests per minute**. And at some point we had **15 million visitors in the waiting room** … we blocked **36 million malicious visitors**." Later: "**80 million requests per minute**" (quoted by a co-guest). "we cannot afford round trips … We need to be able to verify it very fast." **CONFIRMED-DOC**
- **ep013 (Martin Larsen):** "it's not uncommon that we see **90–95%** of the visitors that line up in the waiting room are actually bots … a million, two million people before the sale starts, and then only … 10, 20, 30,000 … are actually real." "we take all the users, offload them to our service, put them in a **sequential line**." **CONFIRMED-DOC**
- **ep015 (Gabor Sivók, Cloud Security Architect):** multi-cloud: "we're partnering with another provider that's **not a fully managed service provider** … Coming from AWS … IAM … it's very different." **CONFIRMED-DOC**. INFERRED (H): this is Akamai Cloud (Linode), per the R3 S17 Akamai partner story.
- **ep021 (CTPO Hans Skovgaard):** agentic traffic will make bursts "even more violent … Autoscaling isn't going to be the answer"; challenges must be "more dynamic, more frequently changing." **CONFIRMED-DOC**
- **ep028 (Sarooghi + AWS):** a feasibility check that verifies agent signatures (Web Bot Auth / SD-JWT trust signals) in the edge connectors ("Lambda … all the other edge connectors"). Rules are customer-configured and applied at the edge. **CONFIRMED-DOC**
- **ep031 (Morten Holm):** Web Bot Auth agent identification is "something we're implementing right now". **CONFIRMED-DOC**

---

## P10 — High Availability White Paper (24 Sep 2026)

**All CONFIRMED-DOC.**

### P10.1 Regions and AZs (exact list now known)
- "Queue-it is deployed in regions with at least 3 Availability Zones. The following regions and Availability Zone are used:"
  - **EU West (Ireland)**: eu-west-1a/b/c
  - **US West (Oregon)**: us-west-2a/b/c
  - **Asia Pacific North East (Tokyo)**: ap-northeast-1b/c/d
  - **South America (São Paulo)**: sa-east-1 (AZs not listed)
- "available even in the unlikely event of two availability zones being unavailable at the same time."

### P10.2 ALB and health checks
- "The ALB uses Queue-it **health check API** to monitor the health of **QueueFront instances deployed on EC2**. It dynamically registers and deregisters new instances."

### P10.3 Cells: segments mapped to partitions
- "Each Queue-it customer has at least one dedicated subdomain … (customerid.queue-it.net …)."
- "Queue-it groups customers in at least **three segments per region** based on their subdomains and has **three independent partitions** continuously running QueueFront runtime. Each customer segment is mapped to a partition with a **dedicated load balancer entry point** … All these partitions are deployed in the three Availability Zones." Example names: "Load balancer **Par-EU-West-1-A**", "Par-EU-West-1-B". "customers in segment B are not impacted even if all partition A EC2 instances (on all three availability zones) are down."
- **DDoS quarantine:** "In the case of a DDoS attack on a given customer segment (which could include a single customer having a high visibility sale …), the Queue-it operations team can quickly point this segment to a **partition without a QueueFront stack deployed**." A single customer under attack can be "isolated on one segment of its own."
- "Queue-it operations team has built **tools to easily move a customer to a segment or map a segment of customers to a given partition**."
- **Canary deploys:** "New releases are deployed and evaluated on a single partition … only after successful testing the deployment is applied to other partitions."

### P10.4 Autoscaling, pre-scaling and load test
- "**aggressive** auto-scaling strategy … Autoscaling will be triggered based on **multiple metrics** … configured to **over-provision** new instances, prioritizing availability … over cost."
- "pre-scale (manually scaling **horizontally and vertically**) ahead of planned events … autoscaling, which could take **2-5 minutes**."
- "load test with **1 million users joining the queue per minute for 2 subsequent minutes** … **0 503 responses** from ALBs and **2 million inflows correctly registered** on the test waiting room."

### P10.5 WAF, Shield and request analysis
- "All Queue-it waiting room access is protected by **AWS WAF** … and **AWS Shield Advanced**."
- "**waiting room specific WAF Web ACL rules** … for example **how many requests per minute can occur for a single Queue ID, regardless of IP**."
- "For special events with very high bot activity … SRE team uses additional tailored AWS WAF Web ACL rules … **throttle down the number of requests to the given waiting room**."
- "QueueFront servers apply tailored **request analysis** and can redirect suspicious requests to a **challenge page** … such as an unusually high number of **Queue IDs requested by a single IP** address in a short period … requiring them to solve a challenge **before entering a waiting room and getting a Queue ID**."

### P10.6 Caching and data stores (new: PostgreSQL)
- "**CloudFront** CDN to cache static assets … When a customer customizes the waiting room theme, all static assets will automatically be deployed to CloudFront."
- "QueueFront also has a **tailored cache service layer to reduce requests to databases (PostgreSQL and DynamoDB)**. In addition to the custom cache, **PostgreSQL is set up with a writer and reader instance**."

### P10.7 Runtime reliability
- "multiple micro services … **circuit breaker** … cuts requests to the faulty service and **serves cached data**."
- **Server-driven polling interval:** "backoff strategies by reducing the frequency of calls … done on **waiting room page status API** calls to get specific Queue ID information (expected waiting time, number of Queue IDs ahead, etc.) and this **API responds with the next time it should be called** by the waiting room JavaScript. The Queue page will also gracefully reduce functionality by **showing the latest correct API response (cached data)** if this API is not responding within the set timeout."
- "AWS **S3** service to store and back important data up … **multi region storage for some important data**."
- VPC security groups; backend services reachable only via VPN or internal addresses; "**Fire drill days**".

### P10.8 Monitoring and DR (RPO/RTO partly answered)
- External monitoring of "Queue segments"; public status at http://status.queue-it.net/; support teams in **Australia, Denmark and the USA**, 24/7.
- **CloudFormation** for all infrastructure.
- "Queue-it uses **PostgreSQL and Dynamo DB** with managed backups (**RDS backup and Dynamo DB multi-AZ read / write**). PostgreSQL is backed up for **30 days** and its data (**waiting room / custom theme data**) can be restored to a specific second within the 30-day retention period."
- "Queue-it also automatically takes **snapshots of the database every hour**. In case RDS is no longer available on an active region, the snapshots are accessible from **another region with RDS PostgreSQL setup in passive mode** and can be **activated within minutes**."
- "Amazon **AMI** images to quickly boot EC2 instances with the software … needed to deploy QueueFront."
- Postmortems for every incident.

---

## P11 — Security, Privacy & Availability FAQ (updated 16 Sep 2026)

**All CONFIRMED-DOC.**
- "We operate in **four different AWS regions** … You can choose whether your data is transferred through data centers residing in the European Union, the United States, Brazil, **South Korea**, or Japan."
  - INFERRED: South Korea is probably served from Tokyo (ap-northeast-1). The HA paper lists no Seoul region.
- "**our admin platform is completely detached from our end-user-facing queue service**" (control and data plane separation confirmed).
- "**Aggressive autoscaling** … can increase costs"; "load test … up to one million virtual users per minute"; "**Minimal third-party usage**: Aside from AWS, our service relies on very few downstream services"; "Fire drill days."
- Bot toolset: "data center blocking, Proof-of-Work challenges, CAPTCHA tests, **anomaly detection**, traffic access rules, queue tokens, and the invite-only waiting room." Ticketmaster: "over 13 billion bots across 17,000 events."
- Data: AES-256 at rest; TLS 1.2/1.3; sensitive data such as emails "automatically deleted after **90 days**"; GO supports MFA, lockout after 5 failed logins, Entra ID/OIDC SSO, and roles Read-only, User, Admin and Owner. Pen tests twice a year (Intigriti); private bug bounty.

## P12 — Blog "Design for Failure AND Success" (Martin Larsen)
- "the client code running on end-users' browsers will **automatically back off** the system and reduce the load … after a few minutes, the resources will be scaled." **CONFIRMED-DOC**
- "We partition customers on our hardware … if we have a high-risk queue, we execute that on **dedicated hardware**"; "**linear horizontal scaling**"; "release new features to only a subset of users"; 100% availability from July 2018 to July 2019. **CONFIRMED-DOC**

## P13 — Cookie statement (6 Feb 2026)
- Cookies are "set by **Waiting Room QueueFront** server responses or by Connector responses," on ".queue-it.net" or on the customer's CNAME domain. **CONFIRMED-DOC**
- Waiting-room-domain cookies and their purposes:
  - `Queue-it-{customerId}________{eventId}`: Queue ID backup "for fault tolerance".
  - A cookie with the Visitor ID and language per waiting room.
  - A cookie that lets QueueFront check whether a **Connector Token was already allocated**, as a fall-back if the `queueittoken` query string is lost (e.g. when the protected server redirects to login).
  - `queueitsoftblock_{queueId}`: "a hash of the CAPTCHA generated by QueueFront in case that an end-user was **softblocked** and successfully solved the challenge."
  - `Queue-it-visitorsession`: a session cookie.
- Connector-domain cookie: `QueueITAccepted-SDFrts345E-V3_{eventId}`. **CONFIRMED-DOC**

## P14 — "How Queue-it works"
- "redirects the visitors who waited in line back to your website in the **correct, sequential order**." "not implemented as a reverse proxy." **CONFIRMED-DOC**
- Scheduled: "At sale or registration start, visitors are **randomized and assigned a place in line** … Visitors who arrive after the sale starts get a first-come, first-served place."
- 24/7: "If traffic inflow exceeds the thresholds you configure, only then will the online queue activate … When the waiting room is empty, Queue-it will switch off the virtual waiting room."
- Invite-only links "contain the **encrypted and signed unique identifier included in the queue token**."
- Edge connector flow (v4 and earlier): in a non-queue situation the visitor is "immediately redirected back (HTTP 302) with a signed token — no waiting room shown"; v5 skips these 302s (Direct Pass). **CONFIRMED-DOC**

## P15 — Rate-based queuing blog
- Rationale: one-in-one-out counts inactive users and needs "**two-way communication** between the queuing system and your systems … an additional dependency/point of failure." Rate-based admission "requir[es] no two-way communication." Outflow is sized with **Little's Law** (λ = L/W, e.g. 1000/5 = 200 per minute). **CONFIRMED-DOC**

## P16 — FIFO + randomization blog
- "**Over 90 million visitors** pass through Queue-it's virtual waiting rooms every day." **CONFIRMED-DOC**
- "While in the pre-queue, visitors **do not get a position in line**." At start, "all visitors in the pre-queue are randomized, just like a raffle." Late arrivals join FIFO at the end. **CONFIRMED-DOC**. This matches P1: a Queue ID first, the queue number only at randomization.

## P17 — AWS APN blog (co-authored by Larsen and Sarooghi)
- "**Amazon DynamoDB serves as the primary datastore for queue state management** … tracking session states and user positions in real time, scaling to handle hundreds of thousands of transactions per second." **CONFIRMED-DOC**
- "Application Load Balancer and Amazon EC2 … **AWS Fargate** provides the foundation for running containerized tasks … API Gateway … Route 53 … CloudWatch … Shield Advanced … **Kinesis** … **OpenSearch Service**"; "more than 10 core AWS services." **CONFIRMED-DOC**
- "Queue-it provides first-in-first-out access through **centralized request management** or randomized access options." **CONFIRMED-DOC**. This is consistent with the centralized sequencing in P4.
- The CloudFront connector uses two Lambda@Edge functions (ViewerRequest and ViewerResponse); "no DNS changes"; prototype in under an hour.
- "more than 1,000 organizations … over **30 billion visitor interactions annually**." **CONFIRMED-DOC**

## P18–P20 — REST API overview, Security & Data page, OpenAPI v2 spec
- **Endpoint:** "customer specific endpoint `https://{customerid}.api2.queue-it.net` … **at most 10 requests per minute to an active event**"; `api-key` header (query string also accepted); JSON or XML. **CONFIRMED-DOC** (P19; upgrades R2's "moderate certainty").
- **Four APIs:** Management, Integration, Statistics and Visitor. The Visitor API exposes "each individual queue item (id, entry, redirect, number in line, custom data)". **CONFIRMED-DOC**. This implies a per-Queue-ID **queue item** record with an entry timestamp, a redirect timestamp and a number in line (INFERRED: a DynamoDB item).
- **OpenAPI v2 (66 operations)**, current paths under `/2_0/`. **CONFIRMED-DOC**
  - Queue state: `PUT /2_0/event/{id}/queue/enable|pause|disable`, `PUT …/queue/speed` ("maximum number of visitors redirected from the queue per minute. The value must be within the allowed minimum and maximum outflow"), `PUT …/end`, and bulk `PUT /2_0/waiting-rooms/bulk/{enable|pause|disable|end}` (up to 100 rooms).
  - Integration Rules: `/2_0/integration/rules`, `/configurations`, `/rules/publish`, `/rules/publish/push-to-web-endpoint`. The older `/2_0/integration/*` endpoints "will be deprecated on 31 December 2026".
  - Also: invite-only identifier lists (bulk add of 100), security profiles, secure sharing links, event aliases, dynamic messages, change log, and API-key management.
  - **Caching hints:**
    - `GET /2_0/event/{id}`: "The response is **cached for up to 1 second**."
    - `GET …/statistics/summary`: "cached to the current minute, with new data becoming available at the start of each new minute."
    - Together these suggest per-minute aggregation of statistics (INFERRED: Kinesis → minute buckets).
  - **Event settings schema:** `QueueOrderAlgorithm` (example `RandomPreQueue`), `SafetyNetMode` (example `OutputThroughput`), `WaitingRoomType` (`Scheduled`, `VisitorPeakProtection`, `InviteOnly`, `HypeProtected`), `QueueStatus` (Running, Paused, NotRunning; "nothing to do with life cycle phases"), `QueueNumberValidityInMinutes`, `MaxNoOfRedirectsPrQueueId`, `SecurityProfileId`, `DatacenterBlockingMode` (`SoftBlock`), `BadActorBlockingLevel`, `ProofOfWorkQueueEnabled`, `AnomalyDetectionCaptchaType`, `BotProtection247Enabled`, `RequireKey`, `RequireEnqueueToken`, `KnowUserSecretKey`.
  - **Statistics summary schema:** `TotalQueueCount`, `TotalQueueCountBeforeStart`, `TotalWaitingInQueueCount`, `TotalLeftQueueCount`, `NoOfRedirectsLastMinute`, `NoOfUniqueRedirectsLastMinute`, `SafetyNetRedirectedCount`, `RedirectorRedirectedCount`, `TotalRedirectedCount`, `TotalOldQueueNumbers`, `TotalExceededMaxRedirectCount`, `ReturningQueueItemsInLessThan30SLastMin`, `VersionTimestamp`.

## C1/C2 — Cloudflare (comparable; THIRD-PARTY)
- Verified from the primary posts:
  - Minute **buckets** (`bucketId` = first-visit minute).
  - Sorted bucket lists, with slots given to the oldest buckets first.
  - ETA = users ahead ÷ average users let in per minute.
  - Two-stage aggregation: Worker → **Data Center Durable Object** → **one Global Durable Object per waiting room**, backed up to the Cache API because Durable Object memory is lost on restart. "every data center gets updated information about changes in traffic within **a few seconds**."
  - **Anywhere slots** for data centers with no history.
  - **Data Center Counters** (small Durable Objects acting as a "ticketing counter") remove per-worker slot division. Latency is usually under 10 ms in the same data center and 60–70 ms for the Anywhere Durable Object.
  - Earlier design rejected: per-worker KV keys, because of KV's eventual consistency and a dependency on core data centers.
- **Not verified in these two posts:** the "20 s queue-page refresh" figure cited in R3 §4.2. It came from other Cloudflare docs or snippets and stays THIRD-PARTY and unverified here.

---

## Corrections & confirmations vs. earlier reports

| # | Earlier claim (R3/R10) and its label | Verdict now | Evidence |
|---|---|---|---|
| 1 | Eventual consistency accepted; reasoning not retrieved | **CONFIRMED** with reasoning: about 1 s of node lag is tolerated; full transactions are impossible at ~100k rps; an entry gate, not inventory; client back-off | P1 [00:26:20–00:29:05], P3 |
| 2 | Flow managers exist and coordinate via DynamoDB; behaviour INFERRED | **CONFIRMED and detailed:** multiple load-balanced flow-manager nodes. Each reports recent request counts (last minute / 10 s / 1 s) into a **shared row (DynamoDB or cache)** where "one of them" decides the next amount, **or** broadcasts via **SNS** so every node computes locally. Decisions cover the next **~10 s** | P1 [00:22:34–00:25:55], P2 |
| 3 | "Single owner per room, lease-based" flow manager (R10 §3.4 diagram, INFERRED) | **CONTRADICTED as stated.** Flow managers are a scalable pool behind an LB that aggregate through shared state or broadcast. Some designated decider exists in pattern 1 ("one of the ones"), but no lease or election was described. Consecutive numbering does "centralize responsibility in one component" | P1 [00:24:42], P4 |
| 4 | Serving-pointer model ETA ≈ (position − pointer) ÷ outflow; INFERRED (H) | **CONFIRMED in substance:** "from number hundred to hundred plus X should be redirected in the next minute"; "open window = which queue numbers are allowed to get redirected in the next 10 seconds" | P1 [00:22:34], P2 |
| 5 | Reclaim unused "old queue numbers"? (R10 diagram, "?") | **CONFIRMED (mechanism):** the open window widens, e.g. up to 2× outflow, when too few eligible visitors were redirected in the previous minute, using historic data. The statistics field `TotalOldQueueNumbers` exists | P1 [00:23:30], P20 |
| 6 | Position allocation by range/block leasing; INFERRED (M) | **Not confirmed; partly contradicted.** Queue IDs are issued at entry. Queue numbers are **consecutive**, kept by a centralized component, and assigned at the randomization event (scheduled rooms) or on arrival (FIFO). Block leasing inside that central component remains possible but undisclosed. Queue-it is researching removing strict numbering | P1 [00:06:14–00:07:10], P4, P16, P17 |
| 7 | Pre-queue gets no position; batch randomization at start | **CONFIRMED;** a Queue ID is issued in the pre-queue and a queue number at randomization ("based on a specific algorithm") | P1, P14, P16; `QueueOrderAlgorithm=RandomPreQueue` (P20) |
| 8 | Polling interval unknown; WebSockets/SSE unknown | **ANSWERED:** HTTP polling of a status API. About **30 s** typical (example), backing off to minutes (e.g. 5 min) under load. **The server returns the next poll time.** The page shows the last good response on timeout. No WebSocket mentioned anywhere | P4, P10.7, P12 |
| 9 | Status endpoint `/spa-api/queue/.../status` (THIRD-PARTY) | Path still THIRD-PARTY; the existence and semantics of a "waiting room page status API" returning ETA, Queue IDs ahead and the next-call time are **CONFIRMED** | P10.7 |
| 10 | Four regions; exact list unclear (R3 guessed eu-west-1/eu-central-1, us-east-1, sa-east-1, ap-northeast-1/-2; R10 listed Oregon/N. Virginia, Ireland/Stockholm, Japan) | **CORRECTED:** **eu-west-1 (Ireland), us-west-2 (Oregon), ap-northeast-1 (Tokyo), sa-east-1 (São Paulo)**. N. Virginia, Stockholm, Frankfurt and Seoul are not listed. The FAQ's "South Korea" data-location option has no dedicated region (INFERRED: served from Tokyo) | P10.1, P11 |
| 11 | ≥3 segments per region; cell per customer subdomain | **CONFIRMED and detailed:** ≥3 segments mapped to **3 partitions per region**, each with its own ALB entry and EC2 fleet across 3 AZs. Ops tooling remaps customers to segments and segments to partitions. A **"partition without a QueueFront stack"** sink quarantines DDoS. Partition-by-partition canary deploys | P10.3, P4 |
| 12 | Route 53 maps subdomain to cell (INFERRED H) | **Still INFERRED** (the mechanism is not named). Tooling to move customers and segments is confirmed; the SE Radio incident confirms "diverge the traffic to another environment" | P10.3, P1 [00:57:47] |
| 13 | No evidence of PostgreSQL; relational store for GO guessed (R3 §2.2) | **CORRECTED:** **RDS PostgreSQL** (writer + reader) holds **waiting-room / custom-theme data** (configuration), with a QueueFront cache layer in front of PostgreSQL and DynamoDB | P10.6, P10.8 |
| 14 | DynamoDB = queue state | **CONFIRMED** (APN blog; Sarooghi: queue ID and place are in Dynamo; 100–200k TPS). Cookies carry validated client-side state | P1 [00:19:24–00:20:24], P17 |
| 15 | Redis/ElastiCache? (unknown) | **Still unknown.** There are in-process memory caches and a "tailored cache service layer"; the technology is not named. "Cache or Dynamo" can hold the flow-manager shared row | P1, P3, P10.6 |
| 16 | SQS/SNS: use INFERRED | **SNS CONFIRMED** as the flow-manager node broadcast. SQS use is still unspecified (a message queue is used to buffer non-urgent writes such as survey answers) | P1 [00:24:42], P7 |
| 17 | Compute: .NET on ECS/EC2 | **Refined:** QueueFront runs on **EC2 instances from AMIs in ASGs behind ALBs** with a health-check API. ECS and Fargate are also used (probably for other microservices; INFERRED). .NET Core on Linux; about 95% C#. ALB path-based routing to per-microservice target groups | P10.2, P10.8, P1, P2, P17 |
| 18 | RPO/RTO not public | **Partly answered for configuration data:** PostgreSQL PITR to the second within 30 days; **hourly cross-region snapshots** to a **passive RDS in another region, activatable "within minutes"**. So config RPO ≤ ~1 h on region loss and RTO in minutes. DynamoDB: managed backups and multi-AZ; **no Global Tables mentioned**. Queue-state DR is **not stated** (INFERRED: in-flight queue state is regional and is not replicated hot) | P10.8, P4 |
| 19 | Incident details unknown | **ANSWERED** (§P1.10): a 100k → 100M/min spike or DDoS. New instances crashed while warming an in-memory **bot trust-score cache** (1–3 min) under **thread starvation**. Fix: a pre-warmed parallel environment (~100 servers) brought up off-LB, then traffic cut over; WAF updated to split bad from good traffic; later changed to **non-blocking lazy warm-up**. 30–40 min to full health; 5xx in the first ~5 min. A second incident (iPhone launch, 0 → 1M in about 1 s, 3–4 min scale-up) led to the pre-scale process | P1, P5 |
| 20 | Fail-open (v5 Direct Pass) | **CONFIRMED and nuanced:** the *connector* fails open on the non-queue path, but the *waiting room* deliberately does **not** release queued visitors early when the backend is degraded ("wait more"). The order is preserved over speed | P1 [01:04:37], R2 |
| 21 | Pre-scaling for scheduled peaks | **CONFIRMED** with process: contractual thresholds, so customers must pre-notify. Pre-scaling is horizontal plus vertical. AWS ALB pre-warm requested for extreme events. Autoscaling is aggressive and over-provisions; normal headroom is about 10× | P5, P10.4, P1 [00:50:01] |
| 22 | Load test "1M virtual users/min" | **CONFIRMED and specified:** 1M joins/min for 2 consecutive minutes, 0 ALB 503s, 2M inflow registered | P10.4 |
| 23 | Management API rate limit 10/min/event (moderate certainty) | **CONFIRMED;** endpoint `{customerid}.api2.queue-it.net` | P19 |
| 24 | Current API paths unknown (Swagger unreachable) | **ANSWERED:** OpenAPI v2 at `/swagger/v2/swagger.json` with 66 operations (§P18–P20). Legacy integration endpoints are deprecated on 31 Dec 2026. The Visitor API is described but its paths are not in this spec | P20, P18 |
| 25 | Visible-at-Peak activation rule (INFERRED: arrival rate vs outflow) | **Still not exact.** `SafetyNetMode` example value is `OutputThroughput`. Docs say "traffic inflow exceeds the thresholds you configure"; Sarooghi says the connector logic estimates "how many requests, how many active visitors" | P2, P14, P20 |
| 26 | Bot checks run before the Queue ID is issued (ordering INFERRED M) | **CONFIRMED** for request analysis: suspicious clients must "solve a challenge before entering a waiting room and getting a Queue ID." WAF rules limit requests per Queue ID regardless of IP and flag many Queue IDs per IP | P10.5, P13 (softblock cookie) |
| 27 | Scale claims | **New figures (CONFIRMED-DOC):** 50–100M requests/min at peak (≈90% bots); 19M rpm with 15M visitors in a room and 36M blocked in one event; "80M requests per minute"; 90M visitors/day; 30B visitor interactions/year; 1,000+ organizations | P1, P9, P16, P17 |
| 28 | Kinesis → OpenSearch for statistics | **CONFIRMED;** Athena also named. Statistics summary is minute-granular and cached to the current minute | P17, P2, P20 |
| 29 | Multi-cloud with Akamai | **CONFIRMED direction:** Kubernetes-based portability; the second provider is "not a fully managed service provider" (INFERRED: Akamai/Linode). Research into running the "queue core" at the edge | P2, P9 (ep015) |
| 30 | Control-plane / data-plane separation | **CONFIRMED explicitly:** "admin platform is completely detached from our end-user-facing queue service." The queue engine is separate from the presentation (custom theme) layer | P11, P3 |

**Still unknown after this pass**
- DynamoDB table and key design.
- How consecutive numbers are generated (atomic counter vs. block allocation in the central component).
- Which flow manager "decides" in shared-row mode, and how it is chosen.
- The exact Safety Net trigger formula.
- The cache technology.
- Whether DynamoDB Global Tables or PITR are used.
- Queue-state behaviour on region loss.
- The status API path (only the THIRD-PARTY path is known).

---

## New insights relevant to designing an equivalent system

All INFERRED design guidance, derived from the CONFIRMED facts above.

1. **Separate identity from position.**
   - Issue an opaque **Queue ID** at first contact, after bot checks. Assign the **queue number** later: at T0 by a batch shuffle of the pre-queue cohort, or on arrival in FIFO mode.
   - Store a per-Queue-ID item: entry time, number, redirect time, redirect count, custom data. That is the shape of the Visitor API.
2. **Run the admission controller as an "open window" over consecutive numbers, recomputed every ~10 s from per-node counters.**
   - Target = outflow per minute.
   - Widen the window (bounded, e.g. ≤2×) when the previous window under-delivered because of no-shows.
   - Keep `QueueNumberValidityInMinutes` so stale numbers expire.
   - Expose metrics such as old queue numbers and returns within 30 s.
3. **Coordinate controllers cheaply.**
   - Either a per-room aggregation row in which each node writes its own counter attribute and one designated node computes the next window, or a broadcast bus (SNS-like) with deterministic local computation.
   - Tolerate ~1 s staleness; never put a distributed transaction on the hot path.
   - Make the decider explicit with a lease. Queue-it left this unstated, and it is the main correctness gap to close in our own design.
4. **Accept that strict consecutive numbering creates a central component** (Queue-it's own admission).
   - Design it as a sharded or replicated sequencer that hands out number blocks, with a documented failure mode.
   - Consider Cloudflare-style minute buckets as the degraded fallback if the sequencer is down (this is Queue-it's stated research direction).
5. **Use a server-driven polling cadence.**
   - The status response carries `nextPollAfter` (default ~30 s). Raise it to minutes under load.
   - The client shows the last good response on timeout or 5xx and never surfaces errors.
   - Serve the first page from a CDN so it "never fails".
6. **Fail closed on order, fail open on protection.**
   - Never release queued visitors early when the backend is degraded.
   - Let connectors pass non-queue traffic when the queue service is unreachable (v5 Direct Pass).
7. **Avoid cold-start cliffs.**
   - Any per-instance cache (trust scores, room config) must warm **asynchronously**. Answer with degraded decisions until it is warm.
   - Reserve threads or bounded pools for warm-up I/O so request floods cannot starve them.
   - Health checks should report "ready" only after minimum warm-up.
   - Keep a scripted "bring up a pre-warmed parallel environment off-LB, then cut over" runbook.
8. **Use cells with a quarantine sink.**
   - Have ≥3 partitions per region, each with its own LB and fleet across 3 AZs.
   - Map tenant subdomains to segments and segments to partitions through tooling.
   - Keep an empty "sink" partition for DDoS-targeted segments.
   - Deploy partition by partition.
9. **Layer edge protections before the Queue ID.**
   - CDN → WAF/Shield (with rate limits per Queue ID and per IP-to-Queue-ID ratio) → app-level request analysis → challenge (PoW/CAPTCHA, a softblock cookie on success) → Queue ID.
   - Rotate challenge payloads dynamically so replaying bots stand out.
10. **Split storage by role.**
    - Hot queue state lives in a horizontally scalable KV store (DynamoDB-class, 100–200k TPS), with in-process caches where staleness is acceptable ("50/50").
    - Room and theme configuration live in a relational DB (writer + reader) behind a cache, with PITR and cross-region snapshot restore. Target config RPO ≤ 1 h and RTO in minutes.
    - Statistics flow through a stream into minute buckets and a search/OLAP store.
    - Buffer non-urgent writes through a queue.
11. **Capacity posture.**
    - Keep about 10× headroom; aggressive autoscaling that over-provisions; ALB pre-warming; contractual pre-notification thresholds that trigger horizontal and vertical pre-scaling.
    - Load-test to a stated envelope, e.g. 1M joins/min for 2 min with 0 LB 503s.
12. **Size outflow with Little's Law** (λ = concurrent capacity ÷ session time). Prefer rate-based admission over one-in-one-out, which needs two-way coupling with the origin.
13. **API hygiene from Queue-it's spec:**
    - Per-tenant API hostnames, a hard per-room rate limit on the management API, and bulk operations (≤100).
    - Publish/version semantics for integration rules, with a push to a customer endpoint.
    - Explicit cache-staleness notes in responses (1 s for room config, per-minute for statistics).
