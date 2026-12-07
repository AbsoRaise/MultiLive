package control

// Physical PC set-1 scan codes for a deliberately small DOM code allowlist.
// No Windows, Alt, function, lock, system, or media keys. The high byte marks
// an extended key; the currently focused Windows layout determines typed text.
var keyScans = map[string]uint16{
	"Escape": 0x01,
	"Digit1": 0x02, "Digit2": 0x03, "Digit3": 0x04, "Digit4": 0x05, "Digit5": 0x06,
	"Digit6": 0x07, "Digit7": 0x08, "Digit8": 0x09, "Digit9": 0x0A, "Digit0": 0x0B,
	"Minus": 0x0C, "Equal": 0x0D, "Backspace": 0x0E, "Tab": 0x0F,
	"KeyQ": 0x10, "KeyW": 0x11, "KeyE": 0x12, "KeyR": 0x13, "KeyT": 0x14,
	"KeyY": 0x15, "KeyU": 0x16, "KeyI": 0x17, "KeyO": 0x18, "KeyP": 0x19,
	"BracketLeft": 0x1A, "BracketRight": 0x1B, "Enter": 0x1C, "ControlLeft": 0x1D,
	"KeyA": 0x1E, "KeyS": 0x1F, "KeyD": 0x20, "KeyF": 0x21, "KeyG": 0x22,
	"KeyH": 0x23, "KeyJ": 0x24, "KeyK": 0x25, "KeyL": 0x26, "Semicolon": 0x27,
	"Quote": 0x28, "Backquote": 0x29, "ShiftLeft": 0x2A, "Backslash": 0x2B,
	"KeyZ": 0x2C, "KeyX": 0x2D, "KeyC": 0x2E, "KeyV": 0x2F, "KeyB": 0x30,
	"KeyN": 0x31, "KeyM": 0x32, "Comma": 0x33, "Period": 0x34, "Slash": 0x35,
	"ShiftRight": 0x36, "Space": 0x39, "IntlBackslash": 0x56,
	"NumpadEnter": 0xE01C, "ControlRight": 0xE01D, "Home": 0xE047, "ArrowUp": 0xE048,
	"PageUp": 0xE049, "ArrowLeft": 0xE04B, "ArrowRight": 0xE04D, "End": 0xE04F,
	"ArrowDown": 0xE050, "PageDown": 0xE051, "Insert": 0xE052, "Delete": 0xE053,
}

func unsafeChord(next string, held func(string) bool, ctrl, shift bool) bool {
	down := func(code string) bool { return next == code || held(code) }
	ctrl = ctrl || down("ControlLeft") || down("ControlRight")
	shift = shift || down("ShiftLeft") || down("ShiftRight")
	// Avoid opening system/task UI, permanent deletion or elevation shortcuts.
	return ((ctrl || shift) && down("Escape")) || (shift && down("Delete")) ||
		(ctrl && shift && (down("Enter") || down("NumpadEnter")))
}
