import axios from "axios";
// change1
const api = axios.create({
  baseURL: import.meta.env.VITE_API_URL || "/api",
});

// Attach JWT on every request if we have one
api.interceptors.request.use((config) => {
  const token = localStorage.getItem("hrms_token");
  if (token) config.headers.Authorization = `Bearer ${token}`;
  return config;
});

// Balance-lock refusals raise a popup wherever they happen (attendance,
// approvals, applying).  Bulk marking reports them inside a 200 response.
const SHORTFALL = /Not enough leave balance/;
const announceShortfall = (messages) => {
  if (messages.length) window.dispatchEvent(new CustomEvent("leave:shortfall", { detail: messages }));
};

// 401 -> clear session and bounce to login
api.interceptors.response.use(
  (r) => {
    const failed = Array.isArray(r.data?.failed) ? r.data.failed : [];
    announceShortfall(failed.map((f) => f.reason || f.error).filter((m) => SHORTFALL.test(m || "")));
    return r;
  },
  (err) => {
    const message = err?.response?.data?.message;
    if (SHORTFALL.test(message || "")) announceShortfall([message]);
    if (err?.response?.status === 401) {
      localStorage.removeItem("hrms_token");
      localStorage.removeItem("hrms_user");
      if (!window.location.pathname.startsWith("/login")) {
        window.location.href = "/login";
      }
    }
    return Promise.reject(err);
  }
);

export default api;
