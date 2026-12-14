#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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

static NSString *windowTitle(AXUIElementRef element, NSString *role) {
  if ([role isEqualToString:(__bridge NSString *)kAXWindowRole]) return readText(element, kAXTitleAttribute, 300);
  id window = readAttribute(element, kAXWindowAttribute);
  if (!window || CFGetTypeID((__bridge CFTypeRef)window) != AXUIElementGetTypeID()) return @"";
  return readText((__bridge AXUIElementRef)window, kAXTitleAttribute, 300);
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

static NSDictionary *inspect(double x, double y) {
  if (!AXIsProcessTrusted()) return @{@"ok": @NO, @"code": @"permission-missing"};

  AXUIElementRef systemWide = AXUIElementCreateSystemWide();
  AXUIElementSetMessagingTimeout(systemWide, 0.25f);
  AXUIElementRef element = NULL;
  AXError hit = AXUIElementCopyElementAtPosition(systemWide, x, y, &element);
  CFRelease(systemWide);
  if (hit != kAXErrorSuccess || !element) return @{@"ok": @NO, @"code": @"no-element"};

  AXUIElementSetMessagingTimeout(element, 0.25f);
  pid_t pid = 0;
  if (AXUIElementGetPid(element, &pid) != kAXErrorSuccess || pid <= 0) {
    CFRelease(element);
    return @{@"ok": @NO, @"code": @"no-element"};
  }
  NSRunningApplication *application = [NSRunningApplication runningApplicationWithProcessIdentifier:pid];
  NSString *role = readText(element, kAXRoleAttribute, 128);
  NSString *subrole = readText(element, kAXSubroleAttribute, 128);
  // Read neither value nor selection on a secure control. If no role is available,
  // fail closed on text rather than reading a control we couldn't classify.
  BOOL redacted = !role.length || [role isEqualToString:@"AXSecureTextField"] ||
                 [subrole isEqualToString:@"AXSecureTextField"];
  NSDictionary *context = @{
    @"appName": boundedText(application.localizedName, 300),
    @"bundleId": boundedText(application.bundleIdentifier, 300),
    @"pid": @(pid),
    @"windowTitle": windowTitle(element, role),
    @"role": role,
    @"subrole": subrole,
    @"text": redacted ? @"" : elementText(element),
    @"redacted": redacted ? @YES : @NO,
    @"bounds": elementBounds(element)
  };
  CFRelease(element);
  return @{@"ok": @YES, @"context": context};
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
    double x, y;
    if (argc == 2 && strcmp(argv[1], "--check") == 0) {
      response = @{@"ok": @YES, @"trusted": AXIsProcessTrusted() ? @YES : @NO};
    } else if (argc == 2 && strcmp(argv[1], "--request-permission") == 0) {
      NSDictionary *options = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
      response = @{@"ok": @YES, @"trusted": AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)options) ? @YES : @NO};
    } else if (argc == 4 && strcmp(argv[1], "--inspect") == 0 && parseCoordinate(argv[2], &x) &&
               parseCoordinate(argv[3], &y)) {
      response = inspect(x, y);
    } else {
      fputs("Usage: point-and-chat-inspector --check | --request-permission | --inspect X Y\n", stderr);
      return EXIT_FAILURE;
    }

    NSData *json = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
    if (!json) return EXIT_FAILURE;
    fwrite(json.bytes, 1, json.length, stdout);
    fputc('\n', stdout);
    return EXIT_SUCCESS;
  }
}
