export const SESSION_KEY = "evoroute.session";

const login = document.querySelector('meta[name="evoroute-session"]');
if (login) {
  sessionStorage.setItem(SESSION_KEY, login.content);
  location.replace("/");
}
