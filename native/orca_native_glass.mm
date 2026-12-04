#include <node_api.h>

#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <Foundation/Foundation.h>
#import <QuartzCore/QuartzCore.h>

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <cstring>
#include <string>

API_AVAILABLE(macos(26.0))
@interface OrcaNativeGlassView : NSGlassEffectView
@end

@implementation OrcaNativeGlassView

- (NSView *)hitTest:(NSPoint)point {
  (void)point;
  return nil;
}

@end

namespace {

enum class GlassStyleOpt {
  Unset,
  Regular,
  Clear,
};

enum class AppearanceOpt {
  Unset,
  Light,
  Dark,
  System,
};

struct GlassOptions {
  bool hasStyle = false;
  GlassStyleOpt style = GlassStyleOpt::Regular;

  bool hasCornerRadius = false;
  double cornerRadius = 12.0;

  bool hasTint = false;
  bool clearTint = false;
  std::string tintString;

  bool hasAppearance = false;
  AppearanceOpt appearance = AppearanceOpt::System;

  bool hasInSuperview = false;
  bool inSuperview = false;
};

struct ActionResult {
  bool ok = false;
  bool attached = false;
  bool removed = false;
  bool inSuperview = false;
  long long windowNumber = 0;
  std::string errorMessage;
};

template <typename Fn>
void RunOnMainThreadSync(Fn &&fn) {
  if ([NSThread isMainThread]) {
    fn();
  } else {
    dispatch_sync(dispatch_get_main_queue(), ^{
      fn();
    });
  }
}

std::string TrimAscii(const std::string &s) {
  size_t start = 0;
  while (start < s.size() && std::isspace(static_cast<unsigned char>(s[start]))) {
    ++start;
  }
  size_t end = s.size();
  while (end > start && std::isspace(static_cast<unsigned char>(s[end - 1]))) {
    --end;
  }
  return s.substr(start, end - start);
}

std::string ToLowerAscii(std::string s) {
  for (char &ch : s) {
    ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
  }
  return s;
}

bool ParseHexValue(const std::string &hex, uint64_t *out) {
  if (hex.empty() || hex.size() > 16) return false;
  uint64_t val = 0;
  for (char c : hex) {
    val <<= 4;
    if (c >= '0' && c <= '9') {
      val |= static_cast<uint64_t>(c - '0');
    } else if (c >= 'a' && c <= 'f') {
      val |= static_cast<uint64_t>(10 + (c - 'a'));
    } else if (c >= 'A' && c <= 'F') {
      val |= static_cast<uint64_t>(10 + (c - 'A'));
    } else {
      return false;
    }
  }
  *out = val;
  return true;
}

NSColor *ParseColorString(const std::string &raw) {
  std::string trimmed = TrimAscii(raw);
  if (trimmed.empty()) return nil;

  std::string lower = ToLowerAscii(trimmed);
  if (lower == "null" || lower == "none" || lower == "transparent") {
    return nil;
  }

  if (trimmed[0] == '#') {
    std::string hex = trimmed.substr(1);
    uint64_t val = 0;
    if (!ParseHexValue(hex, &val)) return nil;
    if (hex.size() == 3) {
      CGFloat r = static_cast<CGFloat>((val >> 8) & 0xF) / 15.0;
      CGFloat g = static_cast<CGFloat>((val >> 4) & 0xF) / 15.0;
      CGFloat b = static_cast<CGFloat>(val & 0xF) / 15.0;
      return [NSColor colorWithSRGBRed:r green:g blue:b alpha:1.0];
    }
    if (hex.size() == 6) {
      CGFloat r = static_cast<CGFloat>((val >> 16) & 0xFF) / 255.0;
      CGFloat g = static_cast<CGFloat>((val >> 8) & 0xFF) / 255.0;
      CGFloat b = static_cast<CGFloat>(val & 0xFF) / 255.0;
      return [NSColor colorWithSRGBRed:r green:g blue:b alpha:1.0];
    }
    if (hex.size() == 8) {
      CGFloat r = static_cast<CGFloat>((val >> 24) & 0xFF) / 255.0;
      CGFloat g = static_cast<CGFloat>((val >> 16) & 0xFF) / 255.0;
      CGFloat b = static_cast<CGFloat>((val >> 8) & 0xFF) / 255.0;
      CGFloat a = static_cast<CGFloat>(val & 0xFF) / 255.0;
      return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
    }
    return nil;
  }

  if (lower.rfind("rgb(", 0) == 0 || lower.rfind("rgba(", 0) == 0) {
    size_t openPos = lower.find('(');
    size_t closePos = lower.rfind(')');
    if (openPos == std::string::npos || closePos == std::string::npos || closePos <= openPos + 1) {
      return nil;
    }
    std::string inner = lower.substr(openPos + 1, closePos - openPos - 1);
    double parts[4] = {0.0, 0.0, 0.0, 1.0};
    int count = 0;
    size_t pos = 0;
    while (pos <= inner.size()) {
      size_t comma = inner.find(',', pos);
      std::string token = (comma == std::string::npos)
                              ? inner.substr(pos)
                              : inner.substr(pos, comma - pos);
      token = TrimAscii(token);
      if (token.empty() || count >= 4) return nil;
      char *endPtr = nullptr;
      double num = std::strtod(token.c_str(), &endPtr);
      if (endPtr == token.c_str() || *endPtr != '\0') return nil;
      parts[count++] = num;
      if (comma == std::string::npos) break;
      pos = comma + 1;
    }
    if (count != 3 && count != 4) return nil;
    auto clamp01 = [](double v) -> CGFloat {
      return static_cast<CGFloat>(std::max(0.0, std::min(1.0, v)));
    };
    CGFloat r = clamp01(parts[0] / 255.0);
    CGFloat g = clamp01(parts[1] / 255.0);
    CGFloat b = clamp01(parts[2] / 255.0);
    CGFloat a = (count == 4) ? clamp01(parts[3]) : 1.0;
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
  }

  return nil;
}

bool GetNapiString(napi_env env, napi_value val, std::string *out) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, nullptr, 0, &len) != napi_ok) {
    return false;
  }
  std::string buf(len + 1, '\0');
  size_t copied = 0;
  if (napi_get_value_string_utf8(env, val, &buf[0], buf.size(), &copied) != napi_ok) {
    return false;
  }
  buf.resize(copied);
  *out = buf;
  return true;
}

bool ParseOptions(napi_env env, napi_value optVal, GlassOptions *out, std::string *err) {
  napi_valuetype valType = napi_undefined;
  if (napi_typeof(env, optVal, &valType) != napi_ok) {
    *err = "Failed to inspect options argument";
    return false;
  }
  if (valType == napi_undefined || valType == napi_null) {
    return true;
  }
  if (valType != napi_object) {
    *err = "options must be an object";
    return false;
  }

  auto getProp = [&](const char *name, napi_value *propVal, bool *hasProp) -> bool {
    bool present = false;
    if (napi_has_named_property(env, optVal, name, &present) != napi_ok) return false;
    *hasProp = present;
    if (!present) return true;
    if (napi_get_named_property(env, optVal, name, propVal) != napi_ok) return false;
    napi_valuetype pt = napi_undefined;
    if (napi_typeof(env, *propVal, &pt) != napi_ok) return false;
    if (pt == napi_undefined) {
      *hasProp = false;
    }
    return true;
  };

  bool hasProp = false;
  napi_value propVal = nullptr;

  if (!getProp("style", &propVal, &hasProp)) {
    *err = "Failed to read options.style";
    return false;
  }
  if (hasProp) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, propVal, &t);
    if (t == napi_string) {
      std::string s;
      if (!GetNapiString(env, propVal, &s)) {
        *err = "Failed to decode options.style";
        return false;
      }
      std::string lower = ToLowerAscii(TrimAscii(s));
      if (lower == "regular") {
        out->hasStyle = true;
        out->style = GlassStyleOpt::Regular;
      } else if (lower == "clear") {
        out->hasStyle = true;
        out->style = GlassStyleOpt::Clear;
      } else {
        *err = "options.style must be 'regular' or 'clear'";
        return false;
      }
    } else if (t != napi_null) {
      *err = "options.style must be a string";
      return false;
    }
  }

  if (!getProp("cornerRadius", &propVal, &hasProp)) {
    *err = "Failed to read options.cornerRadius";
    return false;
  }
  if (hasProp) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, propVal, &t);
    if (t == napi_number) {
      double radius = 0.0;
      if (napi_get_value_double(env, propVal, &radius) != napi_ok || radius < 0.0) {
        *err = "options.cornerRadius must be a non-negative number";
        return false;
      }
      out->hasCornerRadius = true;
      out->cornerRadius = radius;
    } else if (t != napi_null) {
      *err = "options.cornerRadius must be a number";
      return false;
    }
  }

  if (!getProp("tint", &propVal, &hasProp)) {
    *err = "Failed to read options.tint";
    return false;
  }
  if (hasProp) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, propVal, &t);
    if (t == napi_null) {
      out->hasTint = true;
      out->clearTint = true;
    } else if (t == napi_string) {
      std::string s;
      if (!GetNapiString(env, propVal, &s)) {
        *err = "Failed to decode options.tint";
        return false;
      }
      out->hasTint = true;
      out->clearTint = false;
      out->tintString = s;
    } else {
      *err = "options.tint must be a string or null";
      return false;
    }
  }

  if (!getProp("appearance", &propVal, &hasProp)) {
    *err = "Failed to read options.appearance";
    return false;
  }
  if (hasProp) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, propVal, &t);
    if (t == napi_null) {
      out->hasAppearance = true;
      out->appearance = AppearanceOpt::System;
    } else if (t == napi_string) {
      std::string s;
      if (!GetNapiString(env, propVal, &s)) {
        *err = "Failed to decode options.appearance";
        return false;
      }
      std::string lower = ToLowerAscii(TrimAscii(s));
      if (lower == "light") {
        out->hasAppearance = true;
        out->appearance = AppearanceOpt::Light;
      } else if (lower == "dark") {
        out->hasAppearance = true;
        out->appearance = AppearanceOpt::Dark;
      } else if (lower == "system") {
        out->hasAppearance = true;
        out->appearance = AppearanceOpt::System;
      } else {
        *err = "options.appearance must be 'light', 'dark', or 'system'";
        return false;
      }
    } else {
      *err = "options.appearance must be a string or null";
      return false;
    }
  }

  if (!getProp("inSuperview", &propVal, &hasProp)) {
    *err = "Failed to read options.inSuperview";
    return false;
  }
  if (hasProp) {
    napi_valuetype t = napi_undefined;
    napi_typeof(env, propVal, &t);
    if (t == napi_boolean) {
      bool b = false;
      if (napi_get_value_bool(env, propVal, &b) != napi_ok) {
        *err = "Failed to decode options.inSuperview";
        return false;
      }
      out->hasInSuperview = true;
      out->inSuperview = b;
    } else if (t != napi_null) {
      *err = "options.inSuperview must be a boolean";
      return false;
    }
  }

  return true;
}

bool ExtractContentViewPointer(napi_env env, napi_value arg, NSView * __unsafe_unretained *outView, std::string *err) {
  bool isBuf = false;
  if (napi_is_buffer(env, arg, &isBuf) != napi_ok || !isBuf) {
    *err = "Expected a Node Buffer from BrowserWindow.getNativeWindowHandle()";
    return false;
  }
  void *data = nullptr;
  size_t len = 0;
  if (napi_get_buffer_info(env, arg, &data, &len) != napi_ok || data == nullptr || len < sizeof(void *)) {
    *err = "Native window handle Buffer is too small";
    return false;
  }
  NSView *view = *reinterpret_cast<NSView * const *>(data);
  if (view == nil) {
    *err = "Native window handle resolved to nil NSView";
    return false;
  }
  *outView = view;
  return true;
}

API_AVAILABLE(macos(26.0))
OrcaNativeGlassView *FindGlassViewInView(NSView *container) {
  if (!container) return nil;
  for (NSView *sub in container.subviews) {
    if ([sub isKindOfClass:[OrcaNativeGlassView class]]) {
      return static_cast<OrcaNativeGlassView *>(sub);
    }
  }
  return nil;
}

API_AVAILABLE(macos(26.0))
void ApplyOptionsToWindowAndView(
    NSWindow *win,
    OrcaNativeGlassView *glassView,
    const GlassOptions &opts,
    bool isInitialAttach,
    bool isFirstAttach) {
  if (isFirstAttach) {
    [win setOpaque:NO];
    [win setBackgroundColor:[NSColor clearColor]];
    [win setHasShadow:YES];
  }

  if (opts.hasAppearance) {
    switch (opts.appearance) {
      case AppearanceOpt::Light: {
        NSAppearance *aqua = [NSAppearance appearanceNamed:NSAppearanceNameAqua];
        if (win.appearance != aqua) {
          win.appearance = aqua;
        }
        break;
      }
      case AppearanceOpt::Dark: {
        NSAppearance *darkAqua = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
        if (win.appearance != darkAqua) {
          win.appearance = darkAqua;
        }
        break;
      }
      case AppearanceOpt::System:
        if (win.appearance != nil) {
          win.appearance = nil;
        }
        break;
      case AppearanceOpt::Unset:
        break;
    }
  } else if (isFirstAttach && win.appearance != nil) {
    win.appearance = nil;
  }

  if (opts.hasStyle) {
    glassView.style = (opts.style == GlassStyleOpt::Clear)
                          ? NSGlassEffectViewStyleClear
                          : NSGlassEffectViewStyleRegular;
  } else if (isInitialAttach) {
    glassView.style = NSGlassEffectViewStyleRegular;
  }

  CGFloat effectiveRadius = glassView.cornerRadius;
  if (opts.hasCornerRadius) {
    effectiveRadius = static_cast<CGFloat>(opts.cornerRadius);
    glassView.cornerRadius = effectiveRadius;
  } else if (isInitialAttach) {
    effectiveRadius = 12.0;
    glassView.cornerRadius = effectiveRadius;
  }

  glassView.wantsLayer = YES;
  if (glassView.layer) {
    glassView.layer.cornerRadius = effectiveRadius;
    glassView.layer.masksToBounds = (effectiveRadius > 0.0);
  }

  if (opts.hasTint) {
    if (opts.clearTint) {
      glassView.tintColor = nil;
    } else {
      glassView.tintColor = ParseColorString(opts.tintString);
    }
  } else if (isInitialAttach) {
    glassView.tintColor = nil;
  }
}

ActionResult AttachOrUpdateGlass(NSView *contentView, const GlassOptions &opts, bool isUpdateCall) {
  ActionResult res;
  @autoreleasepool {
    if (@available(macOS 26.0, *)) {
      if (!contentView) {
        res.errorMessage = "contentView is nil";
        return res;
      }
      NSWindow *win = [contentView window];
      if (!win) {
        res.errorMessage = "contentView has no NSWindow";
        return res;
      }

      NSView *superview = [contentView superview];
      OrcaNativeGlassView *inContent = FindGlassViewInView(contentView);
      OrcaNativeGlassView *inSuper = FindGlassViewInView(superview);

      OrcaNativeGlassView *existing = inContent ? inContent : inSuper;
      bool existingInSuperview = (inSuper != nil && inContent == nil);

      bool targetInSuperview = existing ? existingInSuperview : false;
      if (opts.hasInSuperview) {
        targetInSuperview = opts.inSuperview;
      }

      if (targetInSuperview && !superview) {
        targetInSuperview = false;
      }

      // If switching container between contentView and superview, remove old view first.
      if (existing && (targetInSuperview != existingInSuperview)) {
        [existing removeFromSuperview];
        existing = nil;
      }

      bool isInitialAttach = (existing == nil);
      if (!existing) {
        NSView *host = targetInSuperview ? superview : contentView;
        OrcaNativeGlassView *glass = [[OrcaNativeGlassView alloc] initWithFrame:host.bounds];
        glass.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
        ApplyOptionsToWindowAndView(win, glass, opts, true, true);
        if (targetInSuperview) {
          [superview addSubview:glass positioned:NSWindowBelow relativeTo:contentView];
        } else {
          [contentView addSubview:glass positioned:NSWindowBelow relativeTo:nil];
        }
        existing = glass;
      } else {
        ApplyOptionsToWindowAndView(win, existing, opts, !isUpdateCall, false);
        NSView *host = targetInSuperview ? superview : contentView;
        if (!NSEqualRects(existing.frame, host.bounds)) {
          existing.frame = host.bounds;
        }
      }

      res.ok = true;
      res.attached = (existing != nil);
      res.inSuperview = targetInSuperview;
      res.windowNumber = static_cast<long long>(win.windowNumber);
      (void)isInitialAttach;
      return res;
    } else {
      res.errorMessage = "NSGlassEffectView requires macOS 26.0 or newer";
      return res;
    }
  }
}

ActionResult DetachGlassFromView(NSView *contentView) {
  ActionResult res;
  @autoreleasepool {
    if (@available(macOS 26.0, *)) {
      if (!contentView) {
        res.errorMessage = "contentView is nil";
        return res;
      }
      bool removed = false;
      for (NSView *sub in [contentView.subviews copy]) {
        if ([sub isKindOfClass:[OrcaNativeGlassView class]]) {
          [sub removeFromSuperview];
          removed = true;
        }
      }
      NSView *superview = [contentView superview];
      if (superview) {
        for (NSView *sub in [superview.subviews copy]) {
          if ([sub isKindOfClass:[OrcaNativeGlassView class]]) {
            [sub removeFromSuperview];
            removed = true;
          }
        }
      }
      res.ok = true;
      res.removed = removed;
      return res;
    } else {
      res.errorMessage = "NSGlassEffectView requires macOS 26.0 or newer";
      return res;
    }
  }
}

napi_value MakeAttachResultObject(napi_env env, const ActionResult &res) {
  napi_value obj = nullptr;
  napi_create_object(env, &obj);

  napi_value vOk = nullptr;
  napi_get_boolean(env, res.ok, &vOk);
  napi_set_named_property(env, obj, "ok", vOk);

  napi_value vAttached = nullptr;
  napi_get_boolean(env, res.attached, &vAttached);
  napi_set_named_property(env, obj, "attached", vAttached);

  napi_value vWinNum = nullptr;
  napi_create_int64(env, res.windowNumber, &vWinNum);
  napi_set_named_property(env, obj, "windowNumber", vWinNum);

  napi_value vInSuper = nullptr;
  napi_get_boolean(env, res.inSuperview, &vInSuper);
  napi_set_named_property(env, obj, "inSuperview", vInSuper);

  return obj;
}

napi_value AttachOrUpdateImpl(napi_env env, napi_callback_info info, bool isUpdateCall) {
  size_t argc = 2;
  napi_value args[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 1) {
    napi_throw_type_error(env, nullptr, "Expected (handleBuf[, options])");
    return nullptr;
  }

  NSView * __unsafe_unretained rawContentView = nil;
  std::string err;
  if (!ExtractContentViewPointer(env, args[0], &rawContentView, &err)) {
    napi_throw_type_error(env, nullptr, err.c_str());
    return nullptr;
  }

  GlassOptions opts;
  if (argc >= 2 && args[1] != nullptr) {
    if (!ParseOptions(env, args[1], &opts, &err)) {
      napi_throw_type_error(env, nullptr, err.c_str());
      return nullptr;
    }
  }

  ActionResult res;
  RunOnMainThreadSync([&]() {
    NSView *contentView = rawContentView;
    res = AttachOrUpdateGlass(contentView, opts, isUpdateCall);
  });

  if (!res.ok) {
    napi_throw_error(env, nullptr, res.errorMessage.c_str());
    return nullptr;
  }
  return MakeAttachResultObject(env, res);
}

napi_value AttachGlass(napi_env env, napi_callback_info info) {
  return AttachOrUpdateImpl(env, info, false);
}

napi_value UpdateGlass(napi_env env, napi_callback_info info) {
  return AttachOrUpdateImpl(env, info, true);
}

napi_value DetachGlass(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1] = {nullptr};
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc < 1) {
    napi_throw_type_error(env, nullptr, "Expected (handleBuf)");
    return nullptr;
  }

  NSView * __unsafe_unretained rawContentView = nil;
  std::string err;
  if (!ExtractContentViewPointer(env, args[0], &rawContentView, &err)) {
    napi_throw_type_error(env, nullptr, err.c_str());
    return nullptr;
  }

  ActionResult res;
  RunOnMainThreadSync([&]() {
    NSView *contentView = rawContentView;
    res = DetachGlassFromView(contentView);
  });

  if (!res.ok) {
    napi_throw_error(env, nullptr, res.errorMessage.c_str());
    return nullptr;
  }

  napi_value obj = nullptr;
  napi_create_object(env, &obj);

  napi_value vOk = nullptr;
  napi_get_boolean(env, res.ok, &vOk);
  napi_set_named_property(env, obj, "ok", vOk);

  napi_value vRemoved = nullptr;
  napi_get_boolean(env, res.removed, &vRemoved);
  napi_set_named_property(env, obj, "removed", vRemoved);

  return obj;
}

napi_value Init(napi_env env, napi_value exports) {
  napi_property_descriptor descs[] = {
      {"attachGlass", nullptr, AttachGlass, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
      {"updateGlass", nullptr, UpdateGlass, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
      {"detachGlass", nullptr, DetachGlass, nullptr, nullptr, nullptr, napi_default_jsproperty, nullptr},
  };
  napi_define_properties(env, exports, sizeof(descs) / sizeof(descs[0]), descs);
  return exports;
}

}  // namespace

NAPI_MODULE(orca_native_glass, Init)
