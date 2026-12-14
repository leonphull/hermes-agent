#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static NSString *boundedText(NSString *text, NSUInteger limit) {
  NSString *trimmed = [text stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
  if (trimmed.length <= limit) return trimmed ?: @"";
  // Don't split a surrogate pair or grapheme at the cap.
  NSRange tail = [trimmed rangeOfComposedCharacterSequenceAtIndex:limit - 1];
  return [trimmed substringToIndex:NSMaxRange(tail) <= limit ? limit : tail.location];
}

static id readAttribute(AXUIElementRef element, CFStringRef attribute) {
  CFTypeRef value = NULL;
  if (AXUIElementCopyAttributeValue(element, attribute, &value) != kAXErrorSuccess) return nil;
  return CFBridgingRelease(value);
}

static NSString *readText(AXUIElementRef element, CFStringRef attribute, NSUInteger limit) {
  id value = readAttribute(element, attribute);
  if ([value isKindOfClass:NSAttributedString.class]) value = [value string];
  if ([value isKindOfClass:NSNumber.class]) value = [value stringValue];
  return [value isKindOfClass:NSString.class] ? boundedText(value, limit) : @"";
}

static NSString *elementText(AXUIElementRef element) {
  CFStringRef attributes[] = {kAXSelectedTextAttribute, kAXValueAttribute, kAXTitleAttribute,
                             kAXDescriptionAttribute, kAXHelpAttribute};
  for (size_t i = 0; i < sizeof(attributes) / sizeof(*attributes); i++) {
    NSString *text = readText(element, attributes[i], 1500);
    if (text.length) return text;
  }
  return @"";
}

static BOOL readGeometry(AXUIElementRef element, CFStringRef attribute, AXValueType type, void *out) {
  id value = readAttribute(element, attribute);
  return value && CFGetTypeID((__bridge CFTypeRef)value) == AXValueGetTypeID() &&
         AXValueGetValue((__bridge AXValueRef)value, type, out);
}

static id elementBounds(AXUIElementRef element) {
  CGPoint position;
  CGSize size;
  if (!readGeometry(element, kAXPositionAttribute, kAXValueCGPointType, &position) ||
      !readGeometry(element, kAXSizeAttribute, kAXValueCGSizeType, &size) ||
      !isfinite(position.x) || !isfinite(position.y) || !isfinite(size.width) || !isfinite(size.height) ||
      size.width <= 0 || size.height <= 0) return NSNull.null;
  return @{@"x": @(position.x), @"y": @(position.y), @"width": @(size.width), @"height": @(size.height)};
}

// The picker is a floating panel. Resolve the visible normal-layer window
// first, then hit-test that application's AX tree rather than the overlay.
static NSDictionary *windowAtPoint(CGPoint point) {
  NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(
    kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements, kCGNullWindowID));
  for (NSDictionary *window in windows) {
    if (![window[(__bridge NSString *)kCGWindowLayer] isEqual:@0]) continue;
    CGRect bounds;
    NSDictionary *rawBounds = window[(__bridge NSString *)kCGWindowBounds];
    if (rawBounds && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)rawBounds, &bounds) &&
        CGRectContainsPoint(bounds, point)) return window;
  }
  return nil;
}

static NSString *appIcon(NSRunningApplication *application) {
  NSImage *icon = application.icon;
  if (!icon && application.bundleURL.path) icon = [NSWorkspace.sharedWorkspace iconForFile:application.bundleURL.path];
  CGImageRef source = [icon CGImageForProposedRect:NULL context:nil hints:nil];
  if (!source) return @"";
  CGColorSpaceRef color = CGColorSpaceCreateDeviceRGB();
  CGContextRef canvas = CGBitmapContextCreate(NULL, 32, 32, 8, 0, color, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
  CGColorSpaceRelease(color);
  if (!canvas) return @"";
  CGContextSetInterpolationQuality(canvas, kCGInterpolationHigh);
  CGContextDrawImage(canvas, CGRectMake(0, 0, 32, 32), source);
  CGImageRef scaled = CGBitmapContextCreateImage(canvas);
  CGContextRelease(canvas);
  if (!scaled) return @"";
  NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:scaled];
  CGImageRelease(scaled);
  NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
  return png.length ? [@"data:image/png;base64," stringByAppendingString:[png base64EncodedStringWithOptions:0]] : @"";
}

static BOOL readableRole(NSString *role, NSString *subrole) {
  if ([subrole isEqualToString:@"AXSecureTextField"]) return NO;
  return [@[@"AXStaticText", @"AXTextField", @"AXTextArea", @"AXButton", @"AXLink", @"AXHeading",
            @"AXCheckBox", @"AXRadioButton", @"AXPopUpButton", @"AXMenuButton", @"AXComboBox",
            @"AXImage", @"AXTab", @"AXCell", @"AXMenuItem", @"AXWindow", @"AXGroup", @"AXScrollArea",
            @"AXWebArea", @"AXToolbar", @"AXList", @"AXTable"] containsObject:role];
}

static NSDictionary *inspect(double x, double y, BOOL hover) {
  if (!AXIsProcessTrusted()) return @{@"ok": @NO, @"code": @"permission-missing"};

  NSDictionary *windowInfo = windowAtPoint(CGPointMake(x, y));
  pid_t pid = [windowInfo[(__bridge NSString *)kCGWindowOwnerPID] intValue];
  AXUIElementRef root = pid > 0 ? AXUIElementCreateApplication(pid) : AXUIElementCreateSystemWide();
  AXUIElementSetMessagingTimeout(root, 0.25f);
  AXUIElementRef element = NULL;
  AXError hit = AXUIElementCopyElementAtPosition(root, x, y, &element);
  CFRelease(root);
  if (hit != kAXErrorSuccess || !element) return @{@"ok": @NO, @"code": @"no-element"};

  AXUIElementSetMessagingTimeout(element, 0.25f);
  pid_t elementPid = 0;
  if (AXUIElementGetPid(element, &elementPid) != kAXErrorSuccess || elementPid <= 0 || (pid > 0 && pid != elementPid)) {
    CFRelease(element);
    return @{@"ok": @NO, @"code": @"no-element"};
  }
  NSRunningApplication *application = [NSRunningApplication runningApplicationWithProcessIdentifier:elementPid];
  NSString *role = readText(element, kAXRoleAttribute, 128);
  CFTypeRef subroleValue = NULL;
  AXError subroleResult = hover ? kAXErrorNoValue : AXUIElementCopyAttributeValue(element, kAXSubroleAttribute, &subroleValue);
  id rawSubrole = CFBridgingRelease(subroleValue);
  NSString *subrole = [rawSubrole isKindOfClass:NSString.class] ? boundedText(rawSubrole, 128) : @"";
  BOOL subroleKnown = (subroleResult == kAXErrorSuccess && subrole.length > 0) ||
    subroleResult == kAXErrorNoValue || subroleResult == kAXErrorAttributeUnsupported;
  BOOL redacted = hover || !subroleKnown || !readableRole(role, subrole);
  id window = [role isEqualToString:@"AXWindow"] ? (__bridge id)element : readAttribute(element, kAXWindowAttribute);
  BOOL hasAXWindow = window && CFGetTypeID((__bridge CFTypeRef)window) == AXUIElementGetTypeID();
  AXUIElementRef axWindow = hasAXWindow ? (__bridge AXUIElementRef)window : NULL;
  NSString *title = axWindow ? readText(axWindow, kAXTitleAttribute, 300) : @"";
  // Match the AX window to the CG hit before issuing an exact handle. Two
  // overlapping windows may belong to the same PID; PID alone is not proof.
  NSNumber *windowId = nil;
  NSDictionary *cgBounds = windowInfo[(__bridge NSString *)kCGWindowBounds];
  CGRect frame;
  CGPoint origin;
  CGSize size;
  if (!hover && axWindow && cgBounds && CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)cgBounds, &frame) &&
      readGeometry(axWindow, kAXPositionAttribute, kAXValueCGPointType, &origin) &&
      readGeometry(axWindow, kAXSizeAttribute, kAXValueCGSizeType, &size) &&
      fabs(frame.origin.x - origin.x) <= 2 && fabs(frame.origin.y - origin.y) <= 2 &&
      fabs(frame.size.width - size.width) <= 2 && fabs(frame.size.height - size.height) <= 2) {
    windowId = windowInfo[(__bridge NSString *)kCGWindowNumber];
  }
  NSDictionary *context = @{
    @"appName": boundedText(application.localizedName, 300),
    @"bundleId": boundedText(application.bundleIdentifier, 300),
    @"pid": @(elementPid),
    @"windowId": (id)windowId ?: NSNull.null,
    @"windowTitle": title,
    @"role": role,
    @"subrole": subrole,
    @"text": redacted ? @"" : elementText(element),
    @"redacted": redacted ? @YES : @NO,
    @"bounds": elementBounds(element),
    @"appIcon": hover ? @"" : appIcon(application)
  };
  CFRelease(element);
  return @{@"ok": @YES, @"context": context};
}

static NSDictionary *captureRect(CGRect rect) {
  if (!CGPreflightScreenCaptureAccess()) return @{@"ok": @NO, @"code": @"screen-permission"};
  NSDictionary *unavailable = @{@"ok": @NO, @"code": @"unavailable"};
  if (@available(macOS 14.0, *)) {
    __block NSDictionary *response = unavailable;
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES
      completionHandler:^(SCShareableContent *content, NSError *error) {
        SCDisplay *display = nil;
        CGRect crop = CGRectNull;
        double bestArea = 0;
        for (SCDisplay *candidate in content.displays) {
          CGRect overlap = CGRectIntersection(rect, CGDisplayBounds(candidate.displayID));
          double area = CGRectIsNull(overlap) ? 0 : overlap.size.width * overlap.size.height;
          if (area > bestArea) {
            bestArea = area;
            display = candidate;
            crop = overlap;
          }
        }
        if (error || !display) {
          dispatch_semaphore_signal(done);
          return;
        }
        CGRect frame = CGDisplayBounds(display.displayID);
        SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:display excludingWindows:@[]];
        SCStreamConfiguration *config = [SCStreamConfiguration new];
        config.showsCursor = NO;
        config.sourceRect = CGRectOffset(crop, -frame.origin.x, -frame.origin.y);
        double scale = fmin(filter.pointPixelScale, 1200.0 / fmax(crop.size.width, crop.size.height));
        config.width = (size_t)fmax(1, round(crop.size.width * scale));
        config.height = (size_t)fmax(1, round(crop.size.height * scale));
        [SCScreenshotManager captureImageWithFilter:filter configuration:config
          completionHandler:^(CGImageRef image, NSError *captureError) {
            if (image && !captureError) {
              NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:image];
              NSData *jpeg = [bitmap representationUsingType:NSBitmapImageFileTypeJPEG
                properties:@{NSImageCompressionFactor: @0.72}];
              if (jpeg.length && jpeg.length <= 1024 * 1024) {
                response = @{@"ok": @YES, @"jpeg": [@"data:image/jpeg;base64,"
                  stringByAppendingString:[jpeg base64EncodedStringWithOptions:0]]};
              }
            }
            dispatch_semaphore_signal(done);
          }];
      }];
    return dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) == 0 ? response : unavailable;
  }
  return unavailable;
}

static CGEventRef pickKey(CGEventTapProxy proxy, CGEventType type, CGEventRef event, void *info) {
  (void)proxy;
  if (type == kCGEventTapDisabledByTimeout || type == kCGEventTapDisabledByUserInput) {
    CGEventTapEnable(*(CFMachPortRef *)info, true);
    return event;
  }
  if (type != kCGEventKeyDown) return event;
  CGEventFlags modifiers = kCGEventFlagMaskCommand | kCGEventFlagMaskControl | kCGEventFlagMaskAlternate | kCGEventFlagMaskShift;
  if (CGEventGetFlags(event) & modifiers) return event;
  int64_t key = CGEventGetIntegerValueField(event, kCGKeyboardEventKeycode);
  if (key != 53 && key != 36 && key != 76) return event;
  if (!CGEventGetIntegerValueField(event, kCGKeyboardEventAutorepeat)) {
    puts(key == 53 ? "cancel" : "confirm");
    fflush(stdout);
  }
  return NULL;
}

static int listenForPickKeys(void) {
  // Avoid a permission prompt from a transient selection gesture.
  if (!AXIsProcessTrusted()) return EXIT_FAILURE;
  pid_t parent = getppid();
  if (parent <= 1) return EXIT_FAILURE;
  CFMachPortRef tap = NULL;
  tap = CGEventTapCreate(kCGSessionEventTap, kCGHeadInsertEventTap, kCGEventTapOptionDefault,
                         CGEventMaskBit(kCGEventKeyDown), pickKey, &tap);
  if (!tap) return EXIT_FAILURE;
  CFRunLoopSourceRef source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0);
  CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
  CGEventTapEnable(tap, true);
  // A killed Electron parent must not leave Return and Escape intercepted.
  CFAbsoluteTime deadline = CFAbsoluteTimeGetCurrent() + 65;
  CFRunLoopTimerRef watchdog = CFRunLoopTimerCreateWithHandler(kCFAllocatorDefault,
    CFAbsoluteTimeGetCurrent() + 0.25, 0.25, 0, 0, ^(CFRunLoopTimerRef timer) {
      (void)timer;
      if (getppid() != parent || CFAbsoluteTimeGetCurrent() >= deadline) CFRunLoopStop(CFRunLoopGetCurrent());
    });
  CFRunLoopAddTimer(CFRunLoopGetCurrent(), watchdog, kCFRunLoopCommonModes);
  CFRunLoopRun();
  CFRunLoopTimerInvalidate(watchdog);
  CFRelease(watchdog);
  CFRelease(source);
  CFRelease(tap);
  return EXIT_SUCCESS;
}

static BOOL parseCoordinate(const char *arg, double *out) {
  char *end = NULL;
  double value = strtod(arg, &end);
  if (end == arg || *end != '\0' || !isfinite(value) || fabs(value) > INT32_MAX) return NO;
  *out = value;
  return YES;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    NSDictionary *response;
    double x, y, width, height;
    if (argc == 2 && strcmp(argv[1], "--check") == 0) {
      response = @{@"ok": @YES, @"trusted": AXIsProcessTrusted() ? @YES : @NO};
    } else if (argc == 2 && strcmp(argv[1], "--request-permission") == 0) {
      NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
      response = @{@"ok": @YES, @"trusted": AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options) ? @YES : @NO};
    } else if (argc == 2 && strcmp(argv[1], "--pick-keys") == 0) {
      return listenForPickKeys();
    } else if (argc == 2 && strcmp(argv[1], "--haptic") == 0) {
      [NSHapticFeedbackManager.defaultPerformer performFeedbackPattern:NSHapticFeedbackPatternAlignment
        performanceTime:NSHapticFeedbackPerformanceTimeNow];
      response = @{@"ok": @YES};
    } else if (argc == 4 && (strcmp(argv[1], "--inspect") == 0 || strcmp(argv[1], "--hover") == 0) &&
               parseCoordinate(argv[2], &x) && parseCoordinate(argv[3], &y)) {
      response = inspect(x, y, strcmp(argv[1], "--hover") == 0);
    } else if (argc == 6 && strcmp(argv[1], "--capture-rect") == 0 && parseCoordinate(argv[2], &x) &&
               parseCoordinate(argv[3], &y) && parseCoordinate(argv[4], &width) && parseCoordinate(argv[5], &height) &&
               width > 0 && height > 0) {
      response = captureRect(CGRectMake(x, y, width, height));
    } else {
      fputs("Usage: point-and-chat-inspector --check | --request-permission | --inspect X Y | --hover X Y | --capture-rect X Y W H | --haptic | --pick-keys\n", stderr);
      return EXIT_FAILURE;
    }

    NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
    if (!json) return EXIT_FAILURE;
    fwrite(json.bytes, 1, json.length, stdout);
    fputc('\n', stdout);
    return EXIT_SUCCESS;
  }
}
