/**
 * Elwazeer POS System — Authoritative Granular RBAC Catalog & Definitions
 * Hierarchical Permission Model: Modules -> Tabs -> Actions
 * Full Backward Compatibility with Legacy Page-Based Permissions
 */

// Legacy Page Permissions (Preserved for compatibility)
const ALL_PERMISSIONS = [
  'Dashboard.html',
  'index.html',
  'Rentals.html',
  'Barcodes.html',
  'Customers.html',
  'Suppliers.html',
  'RentalInventory.html',
  'WornProducts.html',
  'Employees.html',
  'Expenses.html',
  'Reports.html',
  'Settings.html',
  'Alterations.html',
  'Tailoring.html',
];

const DEFAULT_BRANCH_PERMISSIONS = [
  'index.html',
  'Rentals.html',
  'Barcodes.html',
  'Customers.html',
  'Suppliers.html',
  'RentalInventory.html',
  'WornProducts.html',
  'Alterations.html',
  'Tailoring.html',
];

const INVENTORY_ADMIN_PERMISSION = 'inventory_admin';
const INVENTORY_VIEW_ALL_BRANCHES_PERMISSION = 'inventory_view_all_branches';

const EXTRA_PERMISSIONS = [
  INVENTORY_ADMIN_PERMISSION,
  INVENTORY_VIEW_ALL_BRANCHES_PERMISSION,
];

/**
 * Hierarchical Permission Catalog
 * Modules -> Tabs / Subsections -> Actions
 */
const HIERARCHICAL_CATALOG = [
  {
    moduleId: 'pos',
    modulePerm: 'pos.access',
    legacyPerm: 'index.html',
    label: 'الكاشير والفواتير (POS)',
    description: 'تسجيل فواتير المبيعات، البحث، الاسترجاع، وسداد المتبقي',
    group: 'المبيعات والتشغيل',
    tabs: [
      {
        tabId: 'sales',
        label: 'نقطة البيع (Cashier)',
        actions: [
          { id: 'pos.sales.view', label: 'فتح شاشة الكاشير' },
          { id: 'pos.sales.create', label: 'إنشاء فواتير مبيعات' },
          { id: 'pos.sales.discount', label: 'تطبيق خصم على فواتير البيع' },
        ],
      },
      {
        tabId: 'invoices',
        label: 'سجل الفواتير (Invoices)',
        actions: [
          { id: 'pos.invoices.view', label: 'استعراض قائمة الفواتير' },
          { id: 'pos.invoices.search', label: 'البحث المتقدم في الفواتير' },
          { id: 'pos.invoices.print', label: 'طباعة الفواتير والإيصالات' },
          { id: 'pos.invoices.pay_remaining', label: 'سداد المبلغ المتبقي للفاتورة' },
          { id: 'pos.invoices.view_all_branches', label: 'عرض فواتير جميع الفروع', sensitive: true },
          { id: 'pos.invoices.edit', label: 'تعديل الفواتير (محمي بكلمة سر)', sensitive: true, passwordType: 'invoice_edit' },
        ],
      },
      {
        tabId: 'returns',
        label: 'المرتجعات (Returns)',
        actions: [
          { id: 'pos.returns.view', label: 'عرض سجل المرتجعات' },
          { id: 'pos.invoices.refund', label: 'استرجاع الفواتير وصرف المرتجع (محمي بكلمة سر)', sensitive: true, passwordType: 'return' },
        ],
      },
    ],
  },
  {
    moduleId: 'rentals',
    modulePerm: 'rentals.access',
    legacyPerm: 'Rentals.html',
    label: 'عقود التأجير',
    description: 'حجز وتسليم واسترجاع فساتين وبدل التأجير وسداد الحسابات',
    group: 'المبيعات والتشغيل',
    branchFeature: 'rentals', // Can be toggled per branch
    tabs: [
      {
        tabId: 'contracts',
        label: 'إدارة العقود والحجوزات',
        actions: [
          { id: 'rentals.contracts.view', label: 'عرض عقود وحجوزات التأجير' },
          { id: 'rentals.contracts.create', label: 'إنشاء وحجز عقود جديدة' },
          { id: 'rentals.contracts.edit', label: 'تعديل بيانات العقد والحجز' },
          { id: 'rentals.contracts.pickup', label: 'تسليم قطع التأجير للعميل' },
          { id: 'rentals.contracts.settle_payment', label: 'سداد وتصفية حساب عقد التأجير' },
          { id: 'rentals.contracts.prepare', label: 'تجهيز قطع التأجير وتحديث حالة التحضير' },
          { id: 'rentals.contracts.discount', label: 'تطبيق خصم على عقود التأجير' },
          { id: 'rentals.contracts.convert_to_sale', label: 'تحويل عقد التأجير إلى فاتورة بيع', sensitive: true },
          { id: 'rentals.contracts.return', label: 'استلام قطع التأجير وتصفية التأمين' },
          { id: 'rentals.contracts.cancel', label: 'إلغاء الحجز' },
        ],
      },
    ],
  },
  {
    moduleId: 'rental_inventory',
    modulePerm: 'rental_inventory.access',
    legacyPerm: 'RentalInventory.html',
    label: 'مخزون التأجير',
    description: 'إدارة قطع ومقاسات مخزون التأجير والتحقق من التوفر',
    group: 'المخزون والمنتجات',
    branchFeature: 'rentals',
    tabs: [
      {
        tabId: 'inventory',
        label: 'قطع التأجير',
        actions: [
          { id: 'rental_inventory.items.view', label: 'عرض مخزون قطع التأجير' },
          { id: 'rental_inventory.items.create', label: 'إضافة قطعة تأجير جديدة' },
          { id: 'rental_inventory.items.edit', label: 'تعديل مواصفات وأسعار قطعة التأجير' },
          { id: 'rental_inventory.items.delete', label: 'حذف أو تعطيل قطعة تأجير' },
          { id: 'rental_inventory.items.transfer', label: 'تحويل قطع التأجير بين الفروع' },
          { id: 'rental_inventory.items.from_sales', label: 'تحويل أصناف من المبيعات إلى مخزون التأجير', sensitive: true },
        ],
      },
    ],
  },
  {
    moduleId: 'inventory',
    modulePerm: 'inventory.access',
    legacyPerm: 'Suppliers.html',
    label: 'المخزون العام والمنتجات',
    description: 'إدارة المنتجات، الأصناف، التحويلات، وأرصدة الفروع والمخزن',
    group: 'المخزون والمنتجات',
    tabs: [
      {
        tabId: 'products',
        label: 'دليل المنتجات والأصناف',
        actions: [
          { id: 'inventory.products.view', label: 'عرض قائمة المنتجات والأرصدة' },
          { id: 'inventory.products.view_cost', label: 'عرض أسعار التكلفة والشراء (محمي بكلمة سر)', sensitive: true, passwordType: 'profit' },
          { id: 'inventory.products.create', label: 'إضافة منتجات وأصناف جديدة' },
          { id: 'inventory.products.edit', label: 'تعديل المنتجات والأسعار (محمي بكلمة سر)', sensitive: true, passwordType: 'inventory' },
          { id: 'inventory.products.delete', label: 'حذف منتجات من النظام (محمي بكلمة سر)', sensitive: true, passwordType: 'inventory' },
          { id: 'inventory.products.duplicate', label: 'تكرار أو نسخ منتجات (محمي بكلمة سر)', sensitive: true, passwordType: 'inventory' },
        ],
      },
      {
        tabId: 'branch_matrix',
        label: 'أرصدة الفروع والمخزن (Matrix)',
        actions: [
          { id: 'inventory.matrix.view', label: 'عرض مصفوفة وأرصدة الفروع والمخزن' },
          { id: 'inventory_view_all_branches', label: 'رؤية مخزون كافة الفروع' },
        ],
      },
      {
        tabId: 'transfers',
        label: 'التحويلات بين الفروع',
        actions: [
          { id: 'inventory.transfers.view', label: 'عرض سجل ومتابعة التحويلات' },
          { id: 'inventory.transfers.request', label: 'طلب تحويل بضاعة بين الفروع' },
          { id: 'inventory.transfers.approve', label: 'الموافقة على تحويلات المخزون' },
          { id: 'inventory.transfers.receive', label: 'تأكيد استلام شحنة المخزون' },
          { id: 'inventory.transfers.direct', label: 'تحويل مخزون مباشر وفوري بين الفروع', sensitive: true },
        ],
      },
      {
        tabId: 'advanced',
        label: 'صلاحيات مخزنية متقدمة',
        actions: [
          { id: 'inventory_admin', label: 'إدارة متقدمة للمخزون (تحويل، تسعير)' },
        ],
      },
    ],
  },
  {
    moduleId: 'suppliers',
    modulePerm: 'suppliers.access',
    legacyPerm: 'Suppliers.html',
    label: 'سجل الموردين والشركات',
    description: 'دليل الموردين، فواتير التوريد، الدفعات، وكشوف الحساب',
    group: 'المخزون والمنتجات',
    tabs: [
      {
        tabId: 'suppliers_list',
        label: 'دليل الموردين والتوريدات',
        actions: [
          { id: 'suppliers.list.view', label: 'عرض قائمة الموردين وأرصدتهم' },
          { id: 'suppliers.statement.view', label: 'عرض كشف حساب المورد' },
          { id: 'suppliers.create', label: 'إضافة مورد جديد' },
          { id: 'suppliers.edit', label: 'تعديل بيانات مورد' },
          { id: 'suppliers.delete', label: 'أرشفة / تعطيل مورد' },
          { id: 'suppliers.purchases.create', label: 'تسجيل فاتورة توريد / شراء' },
          { id: 'suppliers.payments.create', label: 'تسجيل دفعات وسداد للموردين', sensitive: true },
          { id: 'suppliers.returns.create', label: 'تسجيل مرتجعات للموردين', sensitive: true },
        ],
      },
    ],
  },
  {
    moduleId: 'alterations',
    modulePerm: 'alterations.access',
    legacyPerm: 'Alterations.html',
    label: 'التعديلات والبروفات',
    description: 'تسجيل ومتابعة بروفات وتعديلات الفساتين ومواعيد التسليم',
    group: 'الخياطة والتجهيز',
    tabs: [
      {
        tabId: 'list',
        label: 'سجل التعديلات',
        actions: [
          { id: 'alterations.view', label: 'استعراض التعديلات والبروفات' },
          { id: 'alterations.create', label: 'تسجيل تعديل / بروفة جديدة' },
          { id: 'alterations.edit', label: 'تحديث حالة وموعد التعديل' },
          { id: 'alterations.delete', label: 'حذف سجل تعديل' },
        ],
      },
    ],
  },
  {
    moduleId: 'tailoring',
    modulePerm: 'tailoring.access',
    legacyPerm: 'Tailoring.html',
    label: 'التفصيل والخياطة',
    description: 'إدارة طلبات ومراحل تفصيل الملابس الرجالي والحريمي',
    group: 'الخياطة والتجهيز',
    tabs: [
      {
        tabId: 'orders',
        label: 'طلبات التفصيل',
        actions: [
          { id: 'tailoring.view', label: 'عرض طلبات ومقاسات التفصيل' },
          { id: 'tailoring.create', label: 'إدخال طلب تفصيل ومقاسات جديد' },
          { id: 'tailoring.edit', label: 'تعديل الطلب والدفعات ومراحل التنفيذ' },
          { id: 'tailoring.pay_remaining', label: 'سداد المبلغ المتبقي لطلبات التفصيل' },
          { id: 'tailoring.delete', label: 'إلغاء وحذف طلب تفصيل' },
        ],
      },
    ],
  },
  {
    moduleId: 'customers',
    modulePerm: 'customers.access',
    legacyPerm: 'Customers.html',
    label: 'دليل العملاء والديون',
    description: 'بيانات العملاء، سجلات المشتريات، وكشوف الحساب والمديونيات',
    group: 'العملاء والموظفين',
    tabs: [
      {
        tabId: 'customers_list',
        label: 'سجل العملاء',
        actions: [
          { id: 'customers.list.view', label: 'عرض دليل العملاء ومشترياتهم' },
          { id: 'customers.create', label: 'تسجيل عميل جديد' },
          { id: 'customers.edit', label: 'تعديل بيانات العميل' },
          { id: 'customers.delete', label: 'أرشفة / تعطيل حساب العميل' },
          { id: 'customers.wallet.view', label: 'عرض رصيد وكشف حساب محفظة العميل' },
          { id: 'customers.wallet.topup', label: 'شحن رصيد محفظة العميل' },
          { id: 'customers.wallet.adjust', label: 'تسوية / سحب إداري من محفظة العميل', sensitive: true },
        ],
      },
    ],
  },
  {
    moduleId: 'employees',
    modulePerm: 'employees.access',
    legacyPerm: 'Employees.html',
    label: 'شؤون الموظفين والرواتب',
    description: 'الحضور والانصراف، السلف، ومسير الرواتب الشهرية والخصومات',
    group: 'العملاء والموظفين',
    tabs: [
      {
        tabId: 'staff',
        label: 'بيانات الموظفين',
        actions: [
          { id: 'employees.list.view', label: 'عرض قائمة الموظفين' },
          { id: 'employees.create', label: 'إضافة موظف جديد' },
          { id: 'employees.edit', label: 'تعديل بيانات وراتب الموظف' },
          { id: 'employees.delete', label: 'حذف / تعطيل ملف موظف', sensitive: true },
          { id: 'employees.transfer', label: 'نقل موظف بين الفروع', sensitive: true },
        ],
      },
      {
        tabId: 'attendance',
        label: 'الحضور والانصراف',
        actions: [
          { id: 'employees.attendance.view', label: 'عرض سجلات الحضور والانصراف' },
          { id: 'employees.attendance.edit', label: 'تسجيل وتعديل الحضور والانصراف' },
        ],
      },
      {
        tabId: 'payroll',
        label: 'الرواتب والسلف',
        actions: [
          { id: 'employees.payroll.view', label: 'عرض مسير الرواتب والبدلات (محمي بكلمة سر)', sensitive: true, passwordType: 'salary' },
          { id: 'employees.payroll.execute', label: 'صرف الرواتب الشهرية' },
          { id: 'employees.advances.create', label: 'تسجيل سلفة موظف' },
          { id: 'employees.advances.edit', label: 'تعديل سلفة موظف' },
          { id: 'employees.advances.delete', label: 'حذف سلفة موظف', sensitive: true },
          { id: 'employees.bonuses.create', label: 'إضافة مكافآت أو جزاءات للموظفين', sensitive: true },
        ],
      },
    ],
  },
  {
    moduleId: 'expenses',
    modulePerm: 'expenses.access',
    legacyPerm: 'Expenses.html',
    label: 'المصروفات والعهد والدرج',
    description: 'تسجيل المصروفات النقدية، تقفيل الدرج اليومي، وإدارة العهد',
    group: 'المالية والحسابات',
    tabs: [
      {
        tabId: 'expenses_list',
        label: 'المصروفات اليومية',
        actions: [
          { id: 'expenses.list.view', label: 'عرض سجل المصروفات' },
          { id: 'expenses.create', label: 'تسجيل مصروف نقدي' },
          { id: 'expenses.edit', label: 'تعديل مصروف اليوم' },
          { id: 'expenses.edit_any_day', label: 'تعديل المصروفات في أي يوم (أيام سابقة أو تغيير التاريخ)', sensitive: true },
          { id: 'expenses.delete', label: 'حذف مصروف' },
          { id: 'expenses.delete_any_day', label: 'حذف المصروفات في أي يوم', sensitive: true },
          { id: 'expenses.edit_others', label: 'تعديل أو حذف مصروفات المستخدمين الآخرين', sensitive: true },
          { id: 'expenses.view_all_branches', label: 'عرض مصروفات جميع الفروع', sensitive: true },
        ],
      },
      {
        tabId: 'drawer',
        label: 'تقفيل الدرج والتوريد',
        actions: [
          { id: 'cash_drawer.settlement.view', label: 'معاينة رصيد الدرج النقدي' },
          { id: 'cash_drawer.settlement.close', label: 'اعتماد تقفيل وتوريد الدرج' },
        ],
      },
    ],
  },
  {
    moduleId: 'reports',
    modulePerm: 'reports.access',
    legacyPerm: 'Reports.html',
    label: 'التقارير والأرباح',
    description: 'تقارير الأرباح والمبيعات ومسير الرواتب المعتمد والإكسيل',
    group: 'المالية والحسابات',
    tabs: [
      {
        tabId: 'sales_reports',
        label: 'تقارير المبيعات والتشغيل',
        actions: [
          { id: 'reports.sales.view', label: 'عرض تقارير المبيعات وحركة الفروع' },
          { id: 'reports.daily.view', label: 'عرض التقرير اليومي المفصل' },
          { id: 'reports.monthly.view', label: 'عرض التقارير الشهرية' },
          { id: 'reports.master_sheet.view', label: 'عرض شيت الإكسيل المجمع (Master Sheet)' },
          { id: 'reports.ohda.view', label: 'عرض تقرير العهدة (Ohda)' },
          { id: 'reports.kpi.view', label: 'عرض مؤشرات الأداء (KPI)' },
          { id: 'reports.suppliers_ledger.view', label: 'عرض كشف حساب وأرصدة الموردين في التقارير' },
        ],
      },
      {
        tabId: 'profits',
        label: 'تحليلات الأرباح والمصاريف',
        actions: [
          { id: 'reports.profits.view', label: 'عرض صافي الأرباح والتكاليف (محمي بكلمة سر)', sensitive: true, passwordType: 'profit' },
          { id: 'reports.balances.view', label: 'عرض الأرصدة المالية وأرصدة الفروع (محمي بكلمة سر)', sensitive: true, passwordType: 'balances' },
        ],
      },
      {
        tabId: 'exports',
        label: 'التصدير والطباعة',
        actions: [
          { id: 'reports.export.excel', label: 'تصدير شيتات الإكسيل (.xlsx)' },
          { id: 'reports.export.pdf', label: 'تصدير وطباعة تقارير PDF' },
        ],
      },
    ],
  },
  {
    moduleId: 'barcodes',
    modulePerm: 'barcodes.access',
    legacyPerm: 'Barcodes.html',
    label: 'طباعة الباركود',
    description: 'تصميم وطباعة ملصقات الباركود للقطع والأصناف',
    group: 'المخزون والمنتجات',
    tabs: [
      {
        tabId: 'labels',
        label: 'ملصقات الباركود',
        actions: [
          { id: 'barcodes.generate', label: 'توليد أكواد الباركود' },
          { id: 'barcodes.print', label: 'طباعة ملصقات الباركود' },
        ],
      },
    ],
  },
  {
    moduleId: 'worn_products',
    modulePerm: 'worn_products.access',
    legacyPerm: 'WornProducts.html',
    label: 'الهوالك والتوالف',
    description: 'تسجيل المنتجات المهترئة والتالفة واستبعادها من الجرد',
    group: 'المخزون والمنتجات',
    tabs: [
      {
        tabId: 'worn_list',
        label: 'سجل التوالف',
        actions: [
          { id: 'worn_products.view', label: 'عرض سجل المنتجات التالفة' },
          { id: 'worn_products.create', label: 'تسجيل منتج تالف جديد' },
          { id: 'worn_products.delete', label: 'إلغاء أو حذف تسجيل تالف' },
        ],
      },
    ],
  },
  {
    moduleId: 'dashboard',
    modulePerm: 'dashboard.access',
    legacyPerm: 'Dashboard.html',
    label: 'لوحة التحكم والإحصائيات',
    description: 'مؤشرات الأداء السريعة وإحصائيات العمليات اليومية',
    group: 'الإدارة العامة',
    tabs: [
      {
        tabId: 'overview',
        label: 'المؤشرات الرئيسية',
        actions: [
          { id: 'dashboard.stats.view', label: 'عرض إحصائيات ومخططات لوحة التحكم' },
        ],
      },
    ],
  },
  {
    moduleId: 'settings',
    modulePerm: 'settings.access',
    legacyPerm: 'Settings.html',
    label: 'الإعدادات العامة للنظام',
    description: 'إدارة الفروع وبيانات المؤسسة والنسخ الاحتياطي والصلاحيات',
    group: 'الإدارة العامة',
    tabs: [
      {
        tabId: 'general',
        label: 'بيانات المنشأة والطباعة',
        actions: [
          { id: 'settings.store.edit', label: 'تعديل اسم المتجر والشعارات' },
          { id: 'settings.branches.manage', label: 'إدارة الفروع وخيارات التأجير' },
        ],
      },
      {
        tabId: 'security',
        label: 'المستخدمون والأمان',
        actions: [
          { id: 'settings.users.manage', label: 'إدارة حسابات المستخدمين والصلاحيات' },
          { id: 'settings.passwords.manage', label: 'إدارة كلمات سر العمليات الحساسة' },
          { id: 'balances.bypass_password', label: 'إلغاء طلب كلمة مرور الأرصدة لهذا الحساب', sensitive: true },
        ],
      },
      {
        tabId: 'maintenance',
        label: 'النسخ الاحتياطي والصيانة',
        actions: [
          { id: 'settings.backup.export', label: 'تصدير نسخة احتياطية من قاعدة البيانات' },
          { id: 'settings.backup.restore', label: 'استعادة نسخة احتياطية' },
          { id: 'settings.error_logs.view', label: 'عرض وتحميل سجل أخطاء النظام', sensitive: true },
          { id: 'settings.sync.manage', label: 'إدارة ومراقبة مزامنة الفروع', sensitive: true },
        ],
      },
    ],
  },
];

// Permissions that belong to a catalog tab for UI grouping, but must NEVER grant
// legacy parent module access (e.g. assigning balances.bypass_password must not grant Settings.html).
const NON_MODULE_GRANTING_PERMISSIONS = new Set([
  'balances.bypass_password',
]);

// Mapping from Legacy page identifier to all granular permissions in that module
const LEGACY_TO_GRANULAR_MAP = {};
const GRANULAR_TO_LEGACY_MAP = {};
const ALL_GRANULAR_PERMISSIONS = [];

HIERARCHICAL_CATALOG.forEach((mod) => {
  const modPerms = [mod.modulePerm];
  if (Array.isArray(mod.tabs)) {
    mod.tabs.forEach((tab) => {
      if (Array.isArray(tab.actions)) {
        tab.actions.forEach((act) => {
          ALL_GRANULAR_PERMISSIONS.push(act.id);
          if (!NON_MODULE_GRANTING_PERMISSIONS.has(act.id)) {
            modPerms.push(act.id);
            GRANULAR_TO_LEGACY_MAP[act.id] = mod.legacyPerm;
          }
        });
      }
    });
  }
  GRANULAR_TO_LEGACY_MAP[mod.modulePerm] = mod.legacyPerm;
  ALL_GRANULAR_PERMISSIONS.push(mod.modulePerm);
  if (!LEGACY_TO_GRANULAR_MAP[mod.legacyPerm]) {
    LEGACY_TO_GRANULAR_MAP[mod.legacyPerm] = [];
  }
  LEGACY_TO_GRANULAR_MAP[mod.legacyPerm].push(...modPerms);
  LEGACY_TO_GRANULAR_MAP[mod.legacyPerm] = Array.from(new Set(LEGACY_TO_GRANULAR_MAP[mod.legacyPerm]));
});

// Explicit additions
LEGACY_TO_GRANULAR_MAP['inventory_admin'] = ['inventory_admin'];
LEGACY_TO_GRANULAR_MAP['inventory_view_all_branches'] = ['inventory_view_all_branches'];
GRANULAR_TO_LEGACY_MAP['inventory_admin'] = 'inventory_admin';
GRANULAR_TO_LEGACY_MAP['inventory_view_all_branches'] = 'inventory_view_all_branches';

/**
 * Rich Permission Definitions for Flat UI and Granular Labels
 */
const PERMISSION_DEFINITIONS = [];

// 1. Add module-level and action-level definitions
HIERARCHICAL_CATALOG.forEach((mod) => {
  if (!PERMISSION_DEFINITIONS.some((d) => d.id === mod.legacyPerm)) {
    PERMISSION_DEFINITIONS.push({
      id: mod.legacyPerm,
      label: mod.label,
      description: mod.description,
      group: mod.group,
    });
  }
  if (!PERMISSION_DEFINITIONS.some((d) => d.id === mod.modulePerm)) {
    PERMISSION_DEFINITIONS.push({
      id: mod.modulePerm,
      label: `دخول ${mod.label}`,
      description: mod.description,
      group: mod.group,
    });
  }
  if (Array.isArray(mod.tabs)) {
    mod.tabs.forEach((tab) => {
      if (Array.isArray(tab.actions)) {
        tab.actions.forEach((act) => {
          if (!PERMISSION_DEFINITIONS.some((d) => d.id === act.id)) {
            PERMISSION_DEFINITIONS.push({
              id: act.id,
              label: act.label,
              description: `${mod.label} - ${tab.label}`,
              group: mod.group,
            });
          }
        });
      }
    });
  }
});

// 2. Explicit additions
PERMISSION_DEFINITIONS.push(
  {
    id: INVENTORY_ADMIN_PERMISSION,
    label: 'إدارة متقدمة للمخزون',
    description: 'صلاحية التحويل بين الفروع وتعديل الأصناف والأسعار',
    group: 'صلاحيات متقدمة',
  },
  {
    id: INVENTORY_VIEW_ALL_BRANCHES_PERMISSION,
    label: 'رؤية مخزون كافة الفروع',
    description: 'الاطلاع على أرصدة ومخزون الفروع الأخرى في شاشات الجرد',
    group: 'صلاحيات متقدمة',
  }
);

const PERMISSION_GROUPS = [
  'المبيعات والتشغيل',
  'الخياطة والتجهيز',
  'المخزون والمنتجات',
  'العملاء والموظفين',
  'المالية والحسابات',
  'الإدارة العامة',
  'صلاحيات متقدمة',
];

const PERMISSION_PRESETS = [
  {
    id: 'all',
    label: 'تحديد الكل',
    permissions: [...ALL_PERMISSIONS, ...EXTRA_PERMISSIONS, ...ALL_GRANULAR_PERMISSIONS],
  },
  {
    id: 'cashier',
    label: 'كاشير ومبيعات فقط',
    permissions: [
      'index.html',
      'pos.access',
      'pos.sales.view',
      'pos.sales.create',
      'pos.sales.discount',
      'pos.invoices.view',
      'pos.invoices.print',
      'pos.invoices.pay_remaining',
      'Customers.html',
      'customers.access',
      'customers.list.view',
      'customers.create',
      'customers.wallet.view',
      'customers.wallet.topup',
      'Expenses.html',
      'expenses.access',
      'expenses.list.view',
      'expenses.create',
      'expenses.edit',
    ],
  },
  {
    id: 'rentals_staff',
    label: 'موظف قسم التأجير',
    permissions: [
      'Rentals.html',
      'rentals.access',
      'rentals.contracts.view',
      'rentals.contracts.create',
      'rentals.contracts.edit',
      'rentals.contracts.pickup',
      'rentals.contracts.settle_payment',
      'rentals.contracts.prepare',
      'rentals.contracts.discount',
      'rentals.contracts.return',
      'RentalInventory.html',
      'rental_inventory.access',
      'rental_inventory.items.view',
      'rental_inventory.items.transfer',
      'Alterations.html',
      'alterations.access',
      'alterations.view',
      'Customers.html',
      'customers.access',
      'customers.list.view',
    ],
  },
  {
    id: 'tailoring',
    label: 'تفصيل وخياطة',
    permissions: [
      'Tailoring.html',
      'tailoring.access',
      'tailoring.view',
      'tailoring.create',
      'tailoring.edit',
      'tailoring.pay_remaining',
      'tailoring.delete',
      'Alterations.html',
      'alterations.access',
      'alterations.view',
      'Customers.html',
      'customers.access',
      'customers.list.view',
    ],
  },
  {
    id: 'inventory_staff',
    label: 'مسؤول مخزن',
    permissions: [
      'inventory.access',
      'inventory.products.view',
      'inventory.products.create',
      'inventory.products.edit',
      'inventory.products.duplicate',
      'inventory.matrix.view',
      'inventory.transfers.view',
      'inventory.transfers.request',
      'inventory.transfers.approve',
      'inventory.transfers.receive',
      'rental_inventory.access',
      'rental_inventory.items.view',
      'rental_inventory.items.transfer',
      'barcodes.access',
      'barcodes.generate',
      'barcodes.print',
      'worn_products.access',
      'worn_products.view',
      'worn_products.create',
    ],
  },
  {
    id: 'accountant',
    label: 'محاسب مالي',
    permissions: [
      'Reports.html',
      'reports.access',
      'reports.sales.view',
      'reports.daily.view',
      'reports.monthly.view',
      'reports.master_sheet.view',
      'reports.ohda.view',
      'reports.kpi.view',
      'reports.suppliers_ledger.view',
      'reports.export.excel',
      'reports.export.pdf',
      'Expenses.html',
      'expenses.access',
      'expenses.list.view',
      'expenses.create',
      'expenses.edit',
      'expenses.edit_any_day',
      'expenses.delete',
      'expenses.delete_any_day',
      'expenses.edit_others',
      'expenses.view_all_branches',
      'cash_drawer.settlement.view',
      'cash_drawer.settlement.close',
      'Employees.html',
      'employees.access',
      'employees.list.view',
      'employees.create',
      'employees.edit',
      'employees.payroll.view',
      'employees.payroll.execute',
      'employees.attendance.view',
      'employees.attendance.edit',
      'employees.advances.create',
      'employees.advances.edit',
      'employees.advances.delete',
      'Tailoring.html',
      'tailoring.access',
      'tailoring.view',
      'tailoring.create',
      'tailoring.edit',
      'tailoring.pay_remaining',
      'tailoring.delete',
      'Alterations.html',
      'alterations.access',
      'alterations.view',
      'alterations.create',
      'alterations.edit',
      'alterations.delete',
      'Rentals.html',
      'rentals.access',
      'rentals.contracts.view',
      'rentals.contracts.create',
      'rentals.contracts.edit',
      'rentals.contracts.pickup',
      'rentals.contracts.settle_payment',
      'rentals.contracts.prepare',
      'rentals.contracts.return',
      'rentals.contracts.cancel',
      'Customers.html',
      'customers.access',
      'customers.list.view',
      'customers.create',
      'customers.wallet.view',
      'customers.wallet.topup',
      'customers.edit',
      'pos.access',
      'pos.invoices.view',
      'pos.invoices.search',
      'pos.invoices.print',
      'pos.invoices.pay_remaining',
      'pos.returns.view',
      'suppliers.access',
      'suppliers.list.view',
      'suppliers.statement.view',
      'suppliers.create',
      'suppliers.edit',
      'suppliers.delete',
      'suppliers.purchases.create',
    ],
  },
  {
    id: 'clear',
    label: 'إلغاء التحديد',
    permissions: [],
  },
];

function normalizePermissions(permissions) {
  if (Array.isArray(permissions)) return permissions;
  if (!permissions) return [];
  try {
    const parsed = JSON.parse(permissions);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function defaultPermissionsForRole(role) {
  if (role === 'admin') {
    return [...ALL_PERMISSIONS, ...EXTRA_PERMISSIONS, ...ALL_GRANULAR_PERMISSIONS];
  }
  if (role === 'accountant') {
    const accountantPreset = PERMISSION_PRESETS.find((p) => p.id === 'accountant');
    return accountantPreset ? [...accountantPreset.permissions] : [...DEFAULT_BRANCH_PERMISSIONS];
  }
  return [...DEFAULT_BRANCH_PERMISSIONS];
}

function getUserPermissions(user) {
  if (!user) return [];
  if (user.role === 'admin') return [...ALL_PERMISSIONS, ...EXTRA_PERMISSIONS, ...ALL_GRANULAR_PERMISSIONS];
  if (user.permissions === undefined && user.role) {
    return defaultPermissionsForRole(user.role);
  }
  return normalizePermissions(user.permissions);
}

const SENSITIVE_OR_PRIVILEGED_PERMISSIONS = new Set([
  'pos.invoices.edit',
  'pos.invoices.refund',
  'pos.invoices.view_all_branches',
  'rentals.contracts.convert_to_sale',
  'rental_inventory.items.edit',
  'rental_inventory.items.delete',
  'rental_inventory.items.from_sales',
  'inventory.products.view_cost',
  'inventory.products.edit',
  'inventory.products.delete',
  'inventory.products.duplicate',
  'inventory.transfers.direct',
  'inventory_admin',
  'reports.profits.view',
  'reports.balances.view',
  'balances.bypass_password',
  'employees.delete',
  'employees.transfer',
  'employees.advances.delete',
  'employees.bonuses.create',
  'employees.payroll.view',
  'employees.payroll.execute',
  'alterations.delete',
  'suppliers.access',
  'suppliers.list.view',
  'suppliers.create',
  'suppliers.edit',
  'suppliers.delete',
  'suppliers.purchases.create',
  'suppliers.payments.create',
  'suppliers.returns.create',
  'customers.delete',
  'expenses.delete',
  'expenses.edit_any_day',
  'expenses.delete_any_day',
  'expenses.edit_others',
  'expenses.view_all_branches',
  'worn_products.delete',
  'settings.error_logs.view',
  'settings.sync.manage',
]);

/**
 * Checks whether user has the requested permission.
 * Fully supports both legacy page identifiers (e.g. 'index.html') and granular permissions (e.g. 'pos.sales.create').
 * Sensitive and destructive actions MUST be explicitly assigned and cannot be inherited from broad legacy page permissions.
 */
function hasPermission(user, permission) {
  if (!user) return false;
  if (user.role === 'admin') return true;

  const permissions = getUserPermissions(user);
  if (permissions.includes('*')) return true;
  if (permissions.includes(permission)) return true;

  // Sensitive or destructive actions can NEVER be satisfied by legacy page permissions alone
  if (SENSITIVE_OR_PRIVILEGED_PERMISSIONS.has(permission)) {
    return false;
  }

  // Inventory admin privilege satisfies all inventory.* module actions (strictly excludes suppliers.*)
  if (permissions.includes(INVENTORY_ADMIN_PERMISSION) && permission.startsWith('inventory.')) {
    return true;
  }

  // 1. If requested permission is a legacy page identifier (e.g. 'index.html', 'Suppliers.html'):
  // User has access if they possess the legacy permission directly, OR module access, OR any granular action in that module
  if (LEGACY_TO_GRANULAR_MAP[permission]) {
    const granularSet = LEGACY_TO_GRANULAR_MAP[permission];
    const hasAnyGranular = granularSet.some((gp) => permissions.includes(gp));
    if (hasAnyGranular) return true;
  }

  // 2. If requested permission is non-sensitive granular (e.g. 'inventory.products.view'):
  // If user holds the legacy parent module permission (e.g. 'Suppliers.html'):
  // CRITICAL: The legacy parent permission ONLY acts as a fallback for pure legacy users who have
  // NO granular permissions configured for this legacy module! If the user has any granular permissions
  // configured for this module, their granular assignment is strictly authoritative.
  const legacyParent = GRANULAR_TO_LEGACY_MAP[permission];
  if (legacyParent && permissions.includes(legacyParent)) {
    const moduleGranularSet = LEGACY_TO_GRANULAR_MAP[legacyParent] || [];
    const hasAnyConfiguredGranularInModule = moduleGranularSet.some((gp) => permissions.includes(gp));
    if (!hasAnyConfiguredGranularInModule) {
      return true;
    }
  }

  // 3. If requested permission is module-level access (e.g. 'pos.access', 'inventory.access'):
  // If user holds any action in that module, grant module access
  if (permission.endsWith('.access')) {
    const prefix = permission.replace(/\.access$/, '');
    const hasAnyInModule = permissions.some((p) => p.startsWith(`${prefix}.`));
    if (hasAnyInModule) return true;
  }

  return false;
}

function expandPermissionsWithLegacy(permissions) {
  const list = normalizePermissions(permissions);
  if (!list.length) return [];
  const expanded = new Set(list);

  if (expanded.has('*')) return Array.from(expanded);

  // For each legacy .html permission, if the list already contains granular permissions
  // for that legacy module, clean out the legacy token so it doesn't cause broad accidental grants.
  // Legacy tokens for modules WITHOUT granular permissions are retained to preserve backward compatibility.
  for (const perm of list) {
    if (ALL_PERMISSIONS.includes(perm) || (typeof perm === 'string' && perm.endsWith('.html'))) {
      const moduleGranular = LEGACY_TO_GRANULAR_MAP[perm] || [];
      const hasGranularForThisModule = moduleGranular.some((gp) => list.includes(gp));
      if (hasGranularForThisModule) {
        expanded.delete(perm);
      }
    }
  }

  for (const perm of Array.from(expanded)) {
    if (NON_MODULE_GRANTING_PERMISSIONS.has(perm)) continue;
    const dotIdx = perm.indexOf('.');
    if (dotIdx > 0 && !perm.endsWith('.html')) {
      const modulePrefix = perm.slice(0, dotIdx);
      expanded.add(`${modulePrefix}.access`);
    }
  }

  return Array.from(expanded);
}

function hasInventoryAdminAccess(user) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const permissions = getUserPermissions(user);
  return (
    permissions.includes(INVENTORY_ADMIN_PERMISSION) ||
    permissions.includes('admin') ||
    permissions.includes('manage_inventory') ||
    hasPermission(user, 'inventory.products.edit') ||
    hasPermission(user, 'inventory.products.delete') ||
    hasPermission(user, 'inventory.products.create') ||
    hasPermission(user, 'inventory.transfers.approve')
  );
}

function hasInventoryAllBranchesAccess(user) {
  return Boolean(
    user && (
      user.role === 'admin' ||
      user.branch_scope === 'all' ||
      user.role === 'accountant' ||
      /^(acct|hesabat|accountant|حسابات)/i.test(user.username || '') ||
      hasPermission(user, INVENTORY_VIEW_ALL_BRANCHES_PERMISSION)
    )
  );
}

function isBranchScopedUser(user) {
  return Boolean(
    user &&
    user.role !== 'admin' &&
    user.branch_scope !== 'all' &&
    user.role !== 'accountant' &&
    !/^(acct|hesabat|accountant|حسابات)/i.test(user.username || '')
  );
}

module.exports = {
  ALL_PERMISSIONS,
  DEFAULT_BRANCH_PERMISSIONS,
  INVENTORY_ADMIN_PERMISSION,
  INVENTORY_VIEW_ALL_BRANCHES_PERMISSION,
  EXTRA_PERMISSIONS,
  HIERARCHICAL_CATALOG,
  LEGACY_TO_GRANULAR_MAP,
  GRANULAR_TO_LEGACY_MAP,
  ALL_GRANULAR_PERMISSIONS,
  PERMISSION_DEFINITIONS,
  PERMISSION_GROUPS,
  PERMISSION_PRESETS,
  normalizePermissions,
  expandPermissionsWithLegacy,
  defaultPermissionsForRole,
  getUserPermissions,
  hasPermission,
  hasInventoryAdminAccess,
  hasInventoryAllBranchesAccess,
  isBranchScopedUser,
  SENSITIVE_OR_PRIVILEGED_PERMISSIONS,
};
