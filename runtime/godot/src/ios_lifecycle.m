#import <Foundation/Foundation.h>
#import <UIKit/UIKit.h>
#import <stdatomic.h>

extern int32_t gamealgo_godot_lifecycle_update(int32_t foreground, int64_t now_ms,
    const char *timestamp, const char *local, const char *next_event_id);

extern void gamealgo_godot_duration_sample(int32_t foreground, int64_t now_ms, const char *timestamp, const char *local);

static NSDateFormatter *GameAlgoCreateFormatter(BOOL local) {
    NSDateFormatter *formatter = [[NSDateFormatter alloc] init];
    formatter.locale = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US_POSIX"];
    formatter.calendar = [[NSCalendar alloc] initWithCalendarIdentifier:NSCalendarIdentifierGregorian];
    formatter.timeZone = local ? NSTimeZone.localTimeZone : [NSTimeZone timeZoneForSecondsFromGMT:0];
    formatter.dateFormat = local ? @"yyyy-MM-dd'T'HH:mm:ss.SSSxxx" : @"yyyy-MM-dd'T'HH:mm:ss.SSS'Z'";
    return formatter;
}

@interface GameAlgoGodotLifecycle : NSObject
@property(atomic) BOOL foreground;
@property(nonatomic, strong) NSTimer *heartbeat;
@property(nonatomic) NSTimeInterval lastCheckpoint;
@property(nonatomic, strong) dispatch_queue_t ioQueue;
@property(nonatomic, strong) NSDateFormatter *utcFormatter;
@property(nonatomic, strong) NSDateFormatter *localFormatter;
@property(nonatomic) NSInteger retryFailures;
@property(nonatomic) uint64_t retryGeneration;
- (void)reportSync;
- (void)stop;
@end

@implementation GameAlgoGodotLifecycle {
    atomic_bool _stopped;
    atomic_bool _samplePending;
    atomic_bool _checkpointPending;
}

- (instancetype)init {
    self = [super init];
    if (self) {
        _foreground = UIApplication.sharedApplication.applicationState != UIApplicationStateBackground;
        _lastCheckpoint = NSDate.date.timeIntervalSince1970;
        _ioQueue = dispatch_queue_create("com.gamealgo.godot.lifecycle", DISPATCH_QUEUE_SERIAL);
        _utcFormatter = GameAlgoCreateFormatter(NO);
        _localFormatter = GameAlgoCreateFormatter(YES);
        atomic_init(&_stopped, false);
        atomic_init(&_samplePending, false);
        atomic_init(&_checkpointPending, false);
        NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
        [center addObserver:self selector:@selector(background:) name:UIApplicationDidEnterBackgroundNotification object:nil];
        [center addObserver:self selector:@selector(foreground:) name:UIApplicationWillEnterForegroundNotification object:nil];
        [center addObserver:self selector:@selector(background:) name:UIApplicationWillTerminateNotification object:nil];
        if (@available(iOS 13.0, *)) {
            [center addObserver:self selector:@selector(sceneBackground:) name:UISceneDidEnterBackgroundNotification object:nil];
            [center addObserver:self selector:@selector(foreground:) name:UISceneWillEnterForegroundNotification object:nil];
        }
        // Do not observe resign-active: ads, Control Center and permission
        // dialogs may make the app inactive without putting it in background.
        __weak GameAlgoGodotLifecycle *weakSelf = self;
        _heartbeat = [NSTimer timerWithTimeInterval:1.0 repeats:YES block:^(NSTimer *timer) {
            (void)timer;
            GameAlgoGodotLifecycle *observer = weakSelf;
            if (!observer || atomic_load(&observer->_stopped)) return;
            NSDate *date = NSDate.date;
            NSTimeInterval now = date.timeIntervalSince1970;
            BOOL foreground = UIApplication.sharedApplication.applicationState != UIApplicationStateBackground;
            [observer dispatchSample:foreground date:date];
            if (now - observer.lastCheckpoint >= 10.0) {
                observer.lastCheckpoint = now;
                observer.foreground = foreground;
                if (foreground) {
                    [observer dispatchCheckpoint:date];
                }
            }
        }];
        [NSRunLoop.mainRunLoop addTimer:_heartbeat forMode:NSRunLoopCommonModes];
    }
    return self;
}

- (NSString *)formatUtcOnQueue:(NSDate *)date {
    return [self.utcFormatter stringFromDate:date];
}

- (NSString *)formatLocalOnQueue:(NSDate *)date {
    self.localFormatter.timeZone = NSTimeZone.localTimeZone;
    return [self.localFormatter stringFromDate:date];
}

- (void)dispatchSample:(BOOL)foreground date:(NSDate *)date {
    bool expected = false;
    if (!atomic_compare_exchange_strong(&_samplePending, &expected, true)) {
        return;
    }
    __weak GameAlgoGodotLifecycle *weakSelf = self;
    dispatch_async(self.ioQueue, ^{
        GameAlgoGodotLifecycle *observer = weakSelf;
        if (!observer) return;
        atomic_store(&observer->_samplePending, false);
        if (atomic_load(&observer->_stopped)) return;
        NSString *utc = [observer formatUtcOnQueue:date];
        NSString *local = [observer formatLocalOnQueue:date];
        gamealgo_godot_duration_sample(foreground ? 1 : 0, (int64_t)(date.timeIntervalSince1970 * 1000.0),
            utc.UTF8String, local.UTF8String);
    });
}

- (void)dispatchCheckpoint:(NSDate *)date {
    bool expected = false;
    if (!atomic_compare_exchange_strong(&_checkpointPending, &expected, true)) {
        return;
    }
    __weak GameAlgoGodotLifecycle *weakSelf = self;
    dispatch_async(self.ioQueue, ^{
        GameAlgoGodotLifecycle *observer = weakSelf;
        if (!observer) return;
        atomic_store(&observer->_checkpointPending, false);
        if (atomic_load(&observer->_stopped) || !observer.foreground) return;
        observer.retryGeneration += 1;
        uint64_t gen = observer.retryGeneration;
        [observer executeUpdateOnQueue:YES date:date generation:gen];
    });
}

- (void)foreground:(NSNotification *)notification {
    (void)notification;
    self.foreground = YES;
    self.lastCheckpoint = NSDate.date.timeIntervalSince1970;
    [self reportSync];
}

- (void)background:(NSNotification *)notification {
    (void)notification;
    self.foreground = NO;
    // Synchronous queue+marker commit on the serial I/O queue before iOS
    // suspends or terminates the process, followed by the native flush with
    // its bounded iOS background execution task. No Godot frame required.
    [self reportSync];
}

- (void)sceneBackground:(NSNotification *)notification API_AVAILABLE(ios(13.0)) {
    if (![notification.object isKindOfClass:UIScene.class]) return;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (scene != notification.object &&
            (scene.activationState == UISceneActivationStateForegroundActive ||
             scene.activationState == UISceneActivationStateForegroundInactive)) return;
    }
    [self background:notification];
}

- (void)reportSync {
    BOOL foreground = self.foreground;
    NSDate *now = NSDate.date;
    dispatch_sync(self.ioQueue, ^{
        if (atomic_load(&self->_stopped)) return;
        self.retryGeneration += 1;
        self.retryFailures = 0;
        uint64_t gen = self.retryGeneration;
        [self executeUpdateOnQueue:foreground date:now generation:gen];
    });
}

- (void)executeUpdateOnQueue:(BOOL)foreground date:(NSDate *)date generation:(uint64_t)generation {
    if (atomic_load(&_stopped) || self.retryGeneration != generation) return;
    NSString *utc = [self formatUtcOnQueue:date];
    NSString *local = [self formatLocalOnQueue:date];
    NSString *eventId = NSUUID.UUID.UUIDString.lowercaseString;
    int32_t accepted = gamealgo_godot_lifecycle_update(foreground ? 1 : 0,
        (int64_t)(date.timeIntervalSince1970 * 1000.0), utc.UTF8String, local.UTF8String, eventId.UTF8String);
    if (accepted) {
        self.retryFailures = 0;
        return;
    }
    self.retryFailures += 1;
    NSInteger exponent = self.retryFailures - 1;
    if (exponent > 6) exponent = 6;
    double delaySeconds = 0.25 * (double)(1 << exponent);
    if (delaySeconds > 10.0) delaySeconds = 10.0;
    __weak GameAlgoGodotLifecycle *weakSelf = self;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delaySeconds * NSEC_PER_SEC)), self.ioQueue, ^{
        GameAlgoGodotLifecycle *observer = weakSelf;
        if (!observer || atomic_load(&observer->_stopped) || observer.retryGeneration != generation) return;
        [observer executeUpdateOnQueue:observer.foreground date:NSDate.date generation:generation];
    });
}

- (void)stop {
    atomic_store(&_stopped, true);
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [self.heartbeat invalidate];
    self.heartbeat = nil;
    dispatch_sync(self.ioQueue, ^{
        self.retryGeneration += 1;
    });
}
@end

static GameAlgoGodotLifecycle *observer;

static NSMutableSet<NSNumber *> *GameAlgoActiveBackgroundTasks(void) {
    static NSMutableSet<NSNumber *> *tasks;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        tasks = [NSMutableSet new];
    });
    return tasks;
}

void gamealgo_godot_end_background_task(uintptr_t identifier) {
    UIBackgroundTaskIdentifier taskId = (UIBackgroundTaskIdentifier)identifier;
    if (taskId == UIBackgroundTaskInvalid) return;
    BOOL shouldEnd = NO;
    NSMutableSet<NSNumber *> *tasks = GameAlgoActiveBackgroundTasks();
    @synchronized(tasks) {
        NSNumber *key = @(taskId);
        if ([tasks containsObject:key]) {
            [tasks removeObject:key];
            shouldEnd = YES;
        }
    }
    if (shouldEnd) {
        [UIApplication.sharedApplication endBackgroundTask:taskId];
    }
}

uintptr_t gamealgo_godot_begin_background_task(void) {
    NSMutableSet<NSNumber *> *tasks = GameAlgoActiveBackgroundTasks();
    __block UIBackgroundTaskIdentifier taskId = UIBackgroundTaskInvalid;
    @synchronized(tasks) {
        taskId = [UIApplication.sharedApplication
            beginBackgroundTaskWithName:@"GameAlgo event flush"
                      expirationHandler:^{
                          gamealgo_godot_end_background_task((uintptr_t)taskId);
                      }];
        if (taskId == UIBackgroundTaskInvalid) {
            return 0;
        }
        [tasks addObject:@(taskId)];
    }
    return (uintptr_t)taskId;
}

int32_t gamealgo_godot_lifecycle_install(void) {
    void (^install)(void) = ^{
        if (!observer) observer = [[GameAlgoGodotLifecycle alloc] init];
        // Reconfiguration replaces the Rust backend but not the observer.
        observer.foreground = UIApplication.sharedApplication.applicationState != UIApplicationStateBackground;
        [observer reportSync];
    };
    if (NSThread.isMainThread) install();
    else dispatch_sync(dispatch_get_main_queue(), install);
    return 1;
}

void gamealgo_godot_lifecycle_uninstall(void) {
    void (^uninstall)(void) = ^{
        [observer stop];
        observer = nil;
    };
    if (NSThread.isMainThread) uninstall();
    else dispatch_sync(dispatch_get_main_queue(), uninstall);
}
