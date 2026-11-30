// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=rmq_... load/k6.js
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const AUTH = { authorization: `Bearer ${__ENV.API_KEY}` };
const SNAPSHOT = open("../test/fixtures/snapshot.json");

export const options = {
  scenarios: {
    analyses: { executor: "constant-arrival-rate", exec: "analyse", rate: 20, timeUnit: "1s", duration: "40s", preAllocatedVUs: 20 },
    readers: { executor: "constant-vus", exec: "read", vus: 20, duration: "40s" },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    "http_req_duration{scenario:analyses}": ["p(95)<300"],
    "http_req_duration{scenario:readers}": ["p(95)<200"],
  },
};

export function analyse() {
  const res = http.post(`${BASE}/v1/analyses`, `{"source":"k6","snapshot":${SNAPSHOT}}`, {
    headers: { ...AUTH, "content-type": "application/json" },
  });
  check(res, { "analysis 201": (r) => r.status === 201 });
}

export function read() {
  const res = http.batch([
    ["GET", `${BASE}/v1/analyses?limit=20`, null, { headers: AUTH }],
    ["GET", `${BASE}/v1/rules`],
  ]);
  check(res[0], { "list 200": (r) => r.status === 200 });
  sleep(0.5);
}
