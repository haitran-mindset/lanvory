#include <ApplicationServices/ApplicationServices.h>
#include <CoreGraphics/CoreGraphics.h>
#include <math.h>
#include <node_api.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

static bool g_left_down = false;
static bool g_right_down = false;
static bool g_other_down = false;

static double clamp01(double v) {
  if (!isfinite(v) || v < 0.0) return 0.0;
  if (v > 1.0) return 1.0;
  return v;
}

static CGRect resolve_target_bounds(const char *source_id) {
  if (source_id != NULL && strncmp(source_id, "window:", 7) == 0) {
    unsigned long wid = strtoul(source_id + 7, NULL, 10);
    if (wid > 0) {
      CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)wid);
      if (list != NULL) {
        CGRect rect = CGRectZero;
        if (CFArrayGetCount(list) > 0) {
          CFDictionaryRef info = (CFDictionaryRef)CFArrayGetValueAtIndex(list, 0);
          CFDictionaryRef bounds = info ? (CFDictionaryRef)CFDictionaryGetValue(info, kCGWindowBounds) : NULL;
          if (bounds != NULL && CGRectMakeWithDictionaryRepresentation(bounds, &rect) &&
              rect.size.width > 0 && rect.size.height > 0) {
            CFRelease(list);
            return rect;
          }
        }
        CFRelease(list);
      }
    }
  } else if (source_id != NULL && strncmp(source_id, "screen:", 7) == 0) {
    unsigned long did = strtoul(source_id + 7, NULL, 10);
    if (did > 0) {
      CGRect rect = CGDisplayBounds((CGDirectDisplayID)did);
      if (rect.size.width > 0 && rect.size.height > 0) {
        return rect;
      }
    }
  }
  return CGDisplayBounds(CGMainDisplayID());
}

typedef struct {
  const char *name;
  CGKeyCode code;
} key_map_entry;

static const key_map_entry k_key_map[] = {
  {"KeyA", 0x00}, {"KeyS", 0x01}, {"KeyD", 0x02}, {"KeyF", 0x03}, {"KeyH", 0x04},
  {"KeyG", 0x05}, {"KeyZ", 0x06}, {"KeyX", 0x07}, {"KeyC", 0x08}, {"KeyV", 0x09},
  {"KeyB", 0x0B}, {"KeyQ", 0x0C}, {"KeyW", 0x0D}, {"KeyE", 0x0E}, {"KeyR", 0x0F},
  {"KeyY", 0x10}, {"KeyT", 0x11}, {"Digit1", 0x12}, {"Digit2", 0x13}, {"Digit3", 0x14},
  {"Digit4", 0x15}, {"Digit6", 0x16}, {"Digit5", 0x17}, {"Equal", 0x18}, {"Digit9", 0x19},
  {"Digit7", 0x1A}, {"Minus", 0x1B}, {"Digit8", 0x1C}, {"Digit0", 0x1D},
  {"BracketRight", 0x1E}, {"KeyO", 0x1F}, {"KeyU", 0x20}, {"BracketLeft", 0x21},
  {"KeyI", 0x22}, {"KeyP", 0x23}, {"Enter", 0x24}, {"KeyL", 0x25}, {"KeyJ", 0x26},
  {"Quote", 0x27}, {"KeyK", 0x28}, {"Semicolon", 0x29}, {"Backslash", 0x2A},
  {"Comma", 0x2B}, {"Slash", 0x2C}, {"KeyN", 0x2D}, {"KeyM", 0x2E}, {"Period", 0x2F},
  {"Tab", 0x30}, {"Space", 0x31}, {"Backquote", 0x32}, {"Backspace", 0x33},
  {"Escape", 0x35}, {"MetaRight", 0x36}, {"MetaLeft", 0x37}, {"ShiftLeft", 0x38},
  {"CapsLock", 0x39}, {"AltLeft", 0x3A}, {"ControlLeft", 0x3B}, {"ShiftRight", 0x3C},
  {"AltRight", 0x3D}, {"ControlRight", 0x3E}, {"F12", 0x6F}, {"F11", 0x67},
  {"F10", 0x6D}, {"F9", 0x65}, {"F8", 0x64}, {"F7", 0x62}, {"F6", 0x61}, {"F5", 0x60},
  {"F4", 0x76}, {"F3", 0x63}, {"F2", 0x78}, {"F1", 0x7A}, {"Home", 0x73},
  {"PageUp", 0x74}, {"Delete", 0x75}, {"End", 0x77}, {"PageDown", 0x79},
  {"ArrowLeft", 0x7B}, {"ArrowRight", 0x7C}, {"ArrowDown", 0x7D}, {"ArrowUp", 0x7E},
  {"NumpadDecimal", 0x41}, {"NumpadMultiply", 0x43}, {"NumpadAdd", 0x45},
  {"NumpadClear", 0x47}, {"NumpadDivide", 0x4B}, {"NumpadEnter", 0x4C},
  {"NumpadSubtract", 0x4E}, {"NumpadEqual", 0x51},
  {"Numpad0", 0x52}, {"Numpad1", 0x53}, {"Numpad2", 0x54}, {"Numpad3", 0x55},
  {"Numpad4", 0x56}, {"Numpad5", 0x57}, {"Numpad6", 0x58}, {"Numpad7", 0x59},
  {"Numpad8", 0x5B}, {"Numpad9", 0x5C},
};

static bool lookup_keycode(const char *code, CGKeyCode *out) {
  if (code == NULL || code[0] == '\0') return false;
  size_t count = sizeof(k_key_map) / sizeof(k_key_map[0]);
  for (size_t i = 0; i < count; i++) {
    if (strcmp(code, k_key_map[i].name) == 0) {
      *out = k_key_map[i].code;
      return true;
    }
  }
  return false;
}

static void post_mouse(CGEventType type, CGPoint pt, CGMouseButton button) {
  CGEventRef ev = CGEventCreateMouseEvent(NULL, type, pt, button);
  if (ev != NULL) {
    CGEventPost(kCGHIDEventTap, ev);
    CFRelease(ev);
  }
}

static void release_all_buttons(void) {
  CGPoint pt = CGPointZero;
  CGEventRef cur = CGEventCreate(NULL);
  if (cur != NULL) {
    pt = CGEventGetLocation(cur);
    CFRelease(cur);
  }
  if (g_left_down) {
    post_mouse(kCGEventLeftMouseUp, pt, kCGMouseButtonLeft);
    g_left_down = false;
  }
  if (g_right_down) {
    post_mouse(kCGEventRightMouseUp, pt, kCGMouseButtonRight);
    g_right_down = false;
  }
  if (g_other_down) {
    post_mouse(kCGEventOtherMouseUp, pt, kCGMouseButtonCenter);
    g_other_down = false;
  }
  static const CGKeyCode mods[] = {0x38, 0x3C, 0x3B, 0x3E, 0x3A, 0x3D, 0x37, 0x36};
  for (size_t i = 0; i < sizeof(mods) / sizeof(mods[0]); i++) {
    CGEventRef kev = CGEventCreateKeyboardEvent(NULL, mods[i], false);
    if (kev != NULL) {
      CGEventPost(kCGHIDEventTap, kev);
      CFRelease(kev);
    }
  }
}

static void read_utf8(napi_env env, napi_value val, char *buf, size_t cap) {
  buf[0] = '\0';
  if (val == NULL) return;
  napi_valuetype t;
  if (napi_typeof(env, val, &t) != napi_ok || t != napi_string) return;
  size_t len = 0;
  napi_get_value_string_utf8(env, val, buf, cap, &len);
}

static double read_double(napi_env env, napi_value val, double fallback) {
  if (val == NULL) return fallback;
  napi_valuetype t;
  if (napi_typeof(env, val, &t) != napi_ok || t != napi_number) return fallback;
  double out = fallback;
  napi_get_value_double(env, val, &out);
  return out;
}

static bool read_bool(napi_env env, napi_value val) {
  if (val == NULL) return false;
  napi_valuetype t;
  if (napi_typeof(env, val, &t) != napi_ok || t != napi_boolean) return false;
  bool out = false;
  napi_get_value_bool(env, val, &out);
  return out;
}

static napi_value dispatch_input(napi_env env, napi_callback_info info) {
  size_t argc = 12;
  napi_value argv[12];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);

  char source_id[128] = {0};
  char type[32] = {0};
  char button[16] = {0};
  char code[64] = {0};

  if (argc > 0) read_utf8(env, argv[0], source_id, sizeof(source_id));
  if (argc > 1) read_utf8(env, argv[1], type, sizeof(type));
  double x = argc > 2 ? read_double(env, argv[2], 0.5) : 0.5;
  double y = argc > 3 ? read_double(env, argv[3], 0.5) : 0.5;
  double dx = argc > 4 ? read_double(env, argv[4], 0.0) : 0.0;
  double dy = argc > 5 ? read_double(env, argv[5], 0.0) : 0.0;
  if (argc > 6) read_utf8(env, argv[6], button, sizeof(button));
  if (argc > 7) read_utf8(env, argv[7], code, sizeof(code));
  bool shift = argc > 8 ? read_bool(env, argv[8]) : false;
  bool ctrl = argc > 9 ? read_bool(env, argv[9]) : false;
  bool alt = argc > 10 ? read_bool(env, argv[10]) : false;
  bool meta = argc > 11 ? read_bool(env, argv[11]) : false;

  CGRect bounds = resolve_target_bounds(source_id);
  CGPoint pt = CGPointMake(
    bounds.origin.x + clamp01(x) * bounds.size.width,
    bounds.origin.y + clamp01(y) * bounds.size.height
  );

  if (strcmp(type, "move") == 0) {
    CGEventType ev_type = kCGEventMouseMoved;
    CGMouseButton btn = kCGMouseButtonLeft;
    if (g_left_down) {
      ev_type = kCGEventLeftMouseDragged;
    } else if (g_right_down) {
      ev_type = kCGEventRightMouseDragged;
      btn = kCGMouseButtonRight;
    } else if (g_other_down) {
      ev_type = kCGEventOtherMouseDragged;
      btn = kCGMouseButtonCenter;
    }
    post_mouse(ev_type, pt, btn);
  } else if (strcmp(type, "drag") == 0) {
    post_mouse(kCGEventLeftMouseDragged, pt, kCGMouseButtonLeft);
  } else if (strcmp(type, "down") == 0) {
    if (strcmp(button, "right") == 0) {
      g_right_down = true;
      post_mouse(kCGEventRightMouseDown, pt, kCGMouseButtonRight);
    } else if (strcmp(button, "middle") == 0) {
      g_other_down = true;
      post_mouse(kCGEventOtherMouseDown, pt, kCGMouseButtonCenter);
    } else {
      g_left_down = true;
      post_mouse(kCGEventLeftMouseDown, pt, kCGMouseButtonLeft);
    }
  } else if (strcmp(type, "up") == 0) {
    if (strcmp(button, "right") == 0) {
      g_right_down = false;
      post_mouse(kCGEventRightMouseUp, pt, kCGMouseButtonRight);
    } else if (strcmp(button, "middle") == 0) {
      g_other_down = false;
      post_mouse(kCGEventOtherMouseUp, pt, kCGMouseButtonCenter);
    } else {
      g_left_down = false;
      post_mouse(kCGEventLeftMouseUp, pt, kCGMouseButtonLeft);
    }
  } else if (strcmp(type, "scroll") == 0) {
    int32_t sdy = (int32_t)llround(isfinite(dy) ? dy : 0.0);
    int32_t sdx = (int32_t)llround(isfinite(dx) ? dx : 0.0);
    CGEventRef ev = CGEventCreateScrollWheelEvent(NULL, kCGScrollEventUnitPixel, 2, sdy, sdx);
    if (ev != NULL) {
      CGEventPost(kCGHIDEventTap, ev);
      CFRelease(ev);
    }
  } else if (strcmp(type, "keydown") == 0 || strcmp(type, "keyup") == 0) {
    CGKeyCode kc = 0;
    if (lookup_keycode(code, &kc)) {
      bool is_down = strcmp(type, "keydown") == 0;
      CGEventRef ev = CGEventCreateKeyboardEvent(NULL, kc, is_down);
      if (ev != NULL) {
        CGEventFlags flags = 0;
        if (shift) flags |= kCGEventFlagMaskShift;
        if (ctrl) flags |= kCGEventFlagMaskControl;
        if (alt) flags |= kCGEventFlagMaskAlternate;
        if (meta) flags |= kCGEventFlagMaskCommand;
        if (flags != 0) CGEventSetFlags(ev, flags);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
      }
    }
  } else if (strcmp(type, "release_all") == 0) {
    release_all_buttons();
  }

  napi_value ok;
  napi_get_boolean(env, true, &ok);
  return ok;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor desc = {
    .utf8name = "dispatchInput",
    .method = dispatch_input,
  };
  if (napi_define_properties(env, exports, 1, &desc) != napi_ok) {
    return NULL;
  }
  return exports;
}
