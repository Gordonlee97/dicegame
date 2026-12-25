// Retry schedule for a dropped connection. Knows nothing about sockets: connect() starts one
// attempt, giveUp() runs once when the window has passed without success.

const FIRST_DELAY_MS = 500;
const MAX_DELAY_MS = 5000;
const ATTEMPT_TIMEOUT_MS = 8000;
const WINDOW_MS = 5 * 60000; // the longest the server holds a seat; if it is gone sooner, the server says so

export function createReconnector({ connect, giveUp }) {
    let active = false;
    let attempts = 0;
    let deadline = 0;
    let timer = null;

    function stop() {
        clearTimeout(timer);
        active = false;
    }

    function begin() {
        active = true;
        attempts = 0;
        deadline = Date.now() + WINDOW_MS;
    }

    function attempt() {
        clearTimeout(timer);
        attempts += 1;
        timer = setTimeout(lost, ATTEMPT_TIMEOUT_MS);
        connect();
    }

    // The connection dropped, or an attempt failed or hung.
    function lost() {
        if (!active) {
            begin();
        } else if (Date.now() >= deadline) {
            stop();
            giveUp();
            return;
        }
        clearTimeout(timer);
        timer = setTimeout(attempt, Math.min(MAX_DELAY_MS, FIRST_DELAY_MS * 2 ** attempts));
    }

    // The device woke up or came back online: earlier failures say nothing about now.
    function retryNow() {
        begin();
        attempt();
    }

    return {
        lost,
        retryNow,
        stop,
        get active() {
            return active;
        }
    };
}
