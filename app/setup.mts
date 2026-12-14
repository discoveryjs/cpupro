import { ModelOptions } from '@discoveryjs/discovery';
import { methods, assertions } from './jora/index.mjs';
import prepare from './setup-prepare.mjs';
import { CpuProCallFrame, CpuProLocation, CpuProCategory, CpuProModule, CpuProOwner, CpuProPackage, CpuProScript, CpuProCallFrameCodes } from './prepare/types.js';

export default (function({ defineObjectMarker, addQueryMethods, addQueryAssertions, setPrepare }) {
    defineObjectMarker<CpuProCallFrame>('call-frame', { ref: 'id', title: 'name', page: 'call-frame' });
    defineObjectMarker<CpuProLocation>('call-frame-position', { ref: 'id', title: 'scriptOffset', page: 'location' });
    defineObjectMarker<CpuProModule>('module', { ref: 'id', title: (module) => module.name || module.path, page: 'module' });
    defineObjectMarker<CpuProPackage>('package', { ref: 'id', title: 'name', page: 'package' });
    defineObjectMarker<CpuProCategory>('category', { ref: 'name', title: 'name', page: 'category' });
    defineObjectMarker<CpuProOwner>('owner', { ref: 'id', title: 'name', page: 'owner' });
    // A script is the source of its module, the page of the module shows the script
    defineObjectMarker<CpuProScript>('script', { ref: script => script.module.id, title: 'url', page: 'module' });
    defineObjectMarker<CpuProCallFrameCodes>('call-frame-codes', { /* ref: 'id', */ title: fn => fn.callFrame.name });

    // extend jora's queries with custom methods
    addQueryMethods(methods);
    addQueryAssertions(assertions);

    // FIXME: annotations for struct view
    // addValueAnnotation('#.key in ["selfValue", "nestedValue", "totalValue"] and $ and ($line: #.context.scope.line; $value: valueAndUnit($line); { text: $value.value + $value.unit + " / " + totalMetricPercent(2, $line) })');

    setPrepare(prepare);
} satisfies ModelOptions['setup']);
