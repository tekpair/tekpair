// Set this public URL when deploying to a different Supabase project.
const endpoint = "https://lfsuntijzbdoswbremaw.supabase.co/functions/v1/residential";
const sessionKey = "tekpair.staff";
const unavailable = "Online scheduling is temporarily unavailable. Call (518) 279-6823 or email connor@tekpair.com.";

export function isLoggedIn() {
  return Boolean(sessionStorage.getItem(sessionKey));
}

export function logout() {
  sessionStorage.removeItem(sessionKey);
}

export async function login(email, password) {
  logout();
  const {accessToken} = await api("login", {email, password});
  sessionStorage.setItem(sessionKey, accessToken);
}

export async function api(action, body = {}) {
  const headers = {"Content-Type": "application/json"};
  const token = sessionStorage.getItem(sessionKey);
  if (token) headers.Authorization = "Bearer " + token;
  let response, result;
  try {
    response = await fetch(endpoint, {
      method: "POST", headers, body: JSON.stringify({...body, action}),
      credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(50000)
    });
    result = await response.json();
  } catch {
    throw new Error(unavailable);
  }
  if (!response.ok) {
    const error = new Error(result.error || unavailable);
    error.status = response.status;
    if (error.status === 401 || error.status === 403) logout();
    throw error;
  }
  return result;
}
