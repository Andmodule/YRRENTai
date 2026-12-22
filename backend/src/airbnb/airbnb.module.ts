import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ZodomusModule } from '../integrations/zodomus/zodomus.module';
import { CalendarDatesModule } from '../calendar-dates/calendar-dates.module';
import { PropertyModule } from '../property/property.module';
import { PropertyChannelListingEntity } from '../property/entities/property-channel-listing.entity';
import { OtaPlatformEntity } from '../property/entities/ota-platform.entity';
import { PricePromotionEntity } from '../pricing/entities/price-promotion.entity';
import { PropertyBasePriceEntity } from '../pricing/entities/property-base-price.entity';
import { PropertyLoweringPriceEntity } from '../pricing/entities/pricing-lowering.entity';
import { PropertyPriceDiscountEntity } from '../pricing/entities/property-price-discount.entity';
import { PropertyChannelPricingEntity } from '../pricing/entities/property-channel-pricing.entity';
import { PropertyChannelNightPriceEntity } from '../pricing/entities/property-channel-night-price.entity';
import { ZodomusAirbnbListingEntity } from './airbnb-listing.entity';
import { AirbnbCalendarService } from './airbnb-calendar.service';
import { AirbnbOwnPriceService } from './airbnb-own-price.service';
import { AirbnbCalendarController } from './airbnb-calendar.controller';
import { PropertyChannelProfileEntity } from '../pricing/entities/property-channel-profile.entity';
import { PropertyAirbnbDealsEntity } from '../pricing/entities/property-airbnb-deals.entity';
import { PropertyAirbnbDiscountReadEntity } from './airbnb-discount-read.entity';
import { AirbnbDiscountsService } from './airbnb-discounts.service';
import { AirbnbDiscountsController } from './airbnb-discounts.controller';

/**
 * Airbnb through Zodomus — the pilot listing's activation and calendar (ZODOMUS_AIRBNB_ENABLED, off by default).
 * The host connection lives in integrations/zodomus/airbnb. To remove: drop this module from AppModule.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      ZodomusAirbnbListingEntity,
      PropertyChannelListingEntity,
      OtaPlatformEntity,
      PricePromotionEntity,
      PropertyBasePriceEntity,
      PropertyPriceDiscountEntity,
      PropertyChannelPricingEntity,
      PropertyChannelNightPriceEntity,
      PropertyChannelProfileEntity,
      PropertyAirbnbDealsEntity,
      PropertyAirbnbDiscountReadEntity,
      PropertyLoweringPriceEntity,
    ]),
    ZodomusModule,
    CalendarDatesModule,
    PropertyModule,
  ],
  controllers: [AirbnbCalendarController, AirbnbDiscountsController],
  providers: [AirbnbCalendarService, AirbnbOwnPriceService, AirbnbDiscountsService],
})
export class AirbnbModule {}
