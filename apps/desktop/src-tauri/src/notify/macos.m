#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>

@interface RustCodeNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@property(nonatomic, assign) void (*openThread)(const char *);
@end

@implementation RustCodeNotificationDelegate
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions))complete {
    complete(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))complete {
    if ([response.actionIdentifier isEqualToString:UNNotificationDefaultActionIdentifier]) {
        NSString *thread = response.notification.request.content.userInfo[@"thread"];
        if ([thread isKindOfClass:[NSString class]] && self.openThread) {
            self.openThread(thread.UTF8String);
        }
    }
    complete();
}
@end

static RustCodeNotificationDelegate *notificationDelegate;

static bool hasAppBundle(void) {
    NSBundle *bundle = NSBundle.mainBundle;
    return bundle.bundleIdentifier.length > 0 &&
           [bundle.bundleURL.pathExtension isEqualToString:@"app"];
}

void rustcode_notifications_register(void (*openThread)(const char *)) {
    if (!hasAppBundle()) {
        return;
    }
    notificationDelegate = [RustCodeNotificationDelegate new];
    notificationDelegate.openThread = openThread;
    UNUserNotificationCenter.currentNotificationCenter.delegate = notificationDelegate;
}

bool rustcode_notifications_show(const char *title, const char *body, const char *thread) {
    @autoreleasepool {
        if (!hasAppBundle()) {
            return false;
        }
        UNMutableNotificationContent *content = [UNMutableNotificationContent new];
        content.title = @(title);
        content.body = @(body);
        content.userInfo = @{@"thread": @(thread)};
        UNNotificationRequest *request =
            [UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString
                                                 content:content
                                                 trigger:nil];
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center requestAuthorizationWithOptions:UNAuthorizationOptionAlert
                              completionHandler:^(BOOL granted, NSError *error) {
            if (error) {
                NSLog(@"RustCode notification authorization failed: %@", error);
            }
            if (granted) {
                [center addNotificationRequest:request withCompletionHandler:^(NSError *deliveryError) {
                    if (deliveryError) {
                        NSLog(@"RustCode notification delivery failed: %@", deliveryError);
                    }
                }];
            }
        }];
        return true;
    }
}
