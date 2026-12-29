#import <Foundation/Foundation.h>

// Cocos Creator 3.x reflection class:
// native.reflection.callStaticMethod("GamePropelCocosBridge", "initialize:", json)
//
// Add GamePropelCocosBridge.swift and this file to your iOS target alongside the
// GameAlgoSDK Swift Package. Ensure your target's generated Swift header is imported
// (or replace the forward declaration below with `#import "YourApp-Swift.h"`).

@interface GamePropelCocosBridgeSwift : NSObject
+ (NSString *)initialize:(NSString *)input;
+ (NSString *)read:(NSString *)input;
+ (NSString *)getForegroundTimeMs;
+ (void)send:(NSString *)input completion:(void (^)(NSString *reply))completion;
@end

@interface GamePropelCocosBridge : NSObject
+ (NSString *)initialize:(NSString *)input;
+ (NSString *)read:(NSString *)input;
+ (NSString *)getForegroundTimeMs;
+ (void)send:(NSString *)input;
@end

static NSString *const kGamePropelCocosReplyChannel = @"gamepropel_cocos_reply";

static void dispatchToCocosScript(NSString *replyJson) {
    dispatch_async(dispatch_get_main_queue(), ^{
        Class jsbBridge = NSClassFromString(@"JsbBridge");
        SEL selector = NSSelectorFromString(@"sendToScript:arg1:");
        if (jsbBridge != Nil && [jsbBridge respondsToSelector:selector]) {
            void (*sendFn)(id, SEL, NSString *, NSString *) =
                (void (*)(id, SEL, NSString *, NSString *))[jsbBridge methodForSelector:selector];
            sendFn(jsbBridge, selector, kGamePropelCocosReplyChannel, replyJson);
        }
    });
}

@implementation GamePropelCocosBridge

+ (NSString *)initialize:(NSString *)input {
    return [GamePropelCocosBridgeSwift initialize:(input ?: @"{}")];
}

+ (NSString *)read:(NSString *)input {
    return [GamePropelCocosBridgeSwift read:(input ?: @"{}")];
}

+ (NSString *)getForegroundTimeMs {
    return [GamePropelCocosBridgeSwift getForegroundTimeMs];
}

+ (void)send:(NSString *)input {
    [GamePropelCocosBridgeSwift send:(input ?: @"{}") completion:^(NSString *reply) {
        dispatchToCocosScript(reply ?: @"{\"ok\":false,\"error\":\"Empty native reply\"}");
    }];
}

@end
