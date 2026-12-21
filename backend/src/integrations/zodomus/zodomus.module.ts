import { Module, forwardRef } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ZODOMUS_CLIENT } from './zodomus.tokens';
import { ZodomusClient } from './zodomus.client';
import { ZodomusService } from './zodomus.service';
import { ZodomusSyncService } from './zodomus-sync.service';
import { ZodomusCronService } from './zodomus-cron.service';
import { ZodomusController } from './zodomus.controller';
import { ZodomusWebhookController } from './zodomus-webhook.controller';
import { ZodomusAdminController } from './zodomus-admin.controller';
import { ZodomusApiRefController } from './zodomus-api-ref.controller';
import { BookingEntity } from '../../booking/entities/booking.entity';
import { PropertyEntity } from '../../property/entities/property.entity';
import { PropertyChannelListingEntity } from '../../property/entities/property-channel-listing.entity';
import { PropertyModule } from '../../property/property.module';
import { UserModule } from '../../user/user.module';
import { CalendarModule } from '../../calendar/calendar.module';
import { GuestModule } from '../../guest/guest.module';
import { ZodomusAvailabilityPushService } from './zodomus-availability-push.service';
import { ZodomusRatesPushService } from './zodomus-rates-push.service';
import { ZodomusMappingService } from './zodomus-mapping.service';
import { ZodomusAirbnbHostEntity } from './airbnb/airbnb-host.entity';
import { AirbnbConnectService } from './airbnb/airbnb-connect.service';
import { AirbnbConnectController } from './airbnb/airbnb-connect.controller';
import { OtaAriDayEntity } from './ari-snapshot/ota-ari-day.entity';
import { OtaAriSyncStateEntity } from './ari-snapshot/ota-ari-sync-state.entity';
import { AriSnapshotService } from './ari-snapshot/ari-snapshot.service';

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([BookingEntity, PropertyEntity, PropertyChannelListingEntity, ZodomusAirbnbHostEntity, OtaAriDayEntity, OtaAriSyncStateEntity]),
    PropertyModule,
    UserModule,
    forwardRef(() => CalendarModule),
    GuestModule,
  ],
  controllers: [
    ZodomusController,
    ZodomusWebhookController,
    ZodomusAdminController,
    ZodomusApiRefController,
    AirbnbConnectController,
  ],
  providers: [
    {
      provide: ZODOMUS_CLIENT,
      useFactory: (config: ConfigService): ZodomusClient | null => {
        if (!config.get<boolean>('ZODOMUS_ENABLED')) {
          return null;
        }
        return new ZodomusClient(config);
      },
      inject: [ConfigService],
    },
    ZodomusService,
    ZodomusSyncService,
    ZodomusCronService,
    ZodomusAvailabilityPushService,
    ZodomusRatesPushService,
    ZodomusMappingService,
    AirbnbConnectService,
    AriSnapshotService,
  ],
  exports: [
    // src/airbnb reads Airbnb's discounts with it (an @Optional token that is not exported arrives as undefined).
    ZODOMUS_CLIENT,
    ZodomusService,
    ZodomusSyncService,
    ZodomusAvailabilityPushService,
    ZodomusRatesPushService,
    ZodomusMappingService,
    AirbnbConnectService,
    AriSnapshotService,
  ],
})
export class ZodomusModule {}
