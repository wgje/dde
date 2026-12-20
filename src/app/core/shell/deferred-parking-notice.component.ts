import { Component } from '@angular/core';
import { ParkingNoticeComponent } from '../../features/parking/parking-notice.component';

@Component({
  selector: 'app-deferred-parking-notice',
  standalone: true,
  imports: [ParkingNoticeComponent],
  template: `@defer (on idle) { <app-parking-notice /> }`,
})
export class DeferredParkingNoticeComponent {}
