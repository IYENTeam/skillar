Skillar third-party notices
==========================

PR-8 viewers and P1 controls
---------------------------
Langfuse MIT source SHA: 69181812b87169df157841fce1314ec96ecd2c5a.
References: web/src/components/ui/{textarea,Toaster,MarkdownView,MarkdownViewContent}.tsx,
web/src/components/design-system/{Avatar,Radio,Switch,Spinner,Codeblock,SyntaxHighlight,DateRangeInput,MultiSelectInput}/,
web/src/components/{DiffViewer.tsx,ui/TimePeriodSelect.tsx}.
Destinations: local/dashboard/foundation/{viewers,controls}/ and the matching
site consumers. Preact reimplementation; no Langfuse React or enterprise code
is shipped. Original Langfuse MIT permission notice below applies.

PrismJS 1.30.0: https://github.com/PrismJS/prism
Copyright (c) 2012 Lea Verou. Tokenizer and bundled language grammars only;
automatic DOM highlighting is disabled. No Prism HTML output is inserted.

Sonner 2.0.7: https://github.com/emilkowalski/sonner
Copyright (c) 2023 Emil Kowalski. Status SVG paths and loading-bar mechanism
used in controls/toast-icon.tsx; Sonner/React itself is not a product dependency.

MIT License (PrismJS and Sonner)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

Lucide control icon paths (lucide-react 0.552.0)
----------------------------------------------
Source: https://github.com/lucide-icons/lucide, icons check, x, search, copy,
chevron-down, minus, external-link and loader-circle. Reimplemented as Preact SVG paths in
local/dashboard/foundation/controls/icons.tsx; no React dependency is shipped.
Copyright (c) Lucide Contributors 2025. Portions derived from Feather:
Copyright (c) 2013-2023 Cole Bemis (MIT; permission text below also applies).

ISC License
Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.
THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

Langfuse semantic theme tokens
-----------------------------
PR-4 reimplements table anatomy from these MIT files at the pinned commit below:
web/src/components/table/{data-table,data-table-row-height-switch,
DataTableColumnVisibilityFilter,DataTablePagination,data-table-toolbar,
data-table-controls,FacetHeader,ColumnVisibilityHeader}.tsx,
web/src/components/ui/table.tsx.
Destination: local/dashboard/foundation/table/. Current public Demo v4.77.0
supplies measured paint. Native Preact tables and PR-1/PR-2 controls own behavior;
no React, TanStack, Radix or cmdk runtime is included. The rows-3 icon is a
Lucide path, under the ISC notice above.

PR-5 reimplements MIT widget anatomy at the pinned commit below:
web/src/components/ui/card.tsx,
web/src/features/widgets/chart-library/BigNumber.tsx,
web/src/components/design-system/charts/{BarChart/BarChart,LineChart/LineChart,HistogramChart/HistogramChart}.tsx,
web/src/components/design-system/internal/charts/{BarChartCore,SeriesChartCore,ChartTooltip}.tsx,
web/src/features/topics/TopicsEmptyState.tsx,
web/src/components/design-system/{Alert/Alert,Callout/Callout,StatusMessage/StatusMessage}.tsx.
Destination: local/dashboard/foundation/widgets/.
Charts retain Skillar's zero-baseline and missing-data semantics, with native
data-table alternatives and Preact keyboard interactions. Reference-only React
renderers are external evidence and are not shipped.

Shell anatomy is reimplemented from MIT files at the pinned commit below:
web/src/components/design-system/Tabs/Tabs.tsx,
web/src/components/ui/{sidebar,breadcrumb,command}.tsx,
web/src/components/layouts/page-header.tsx.
Destination: local/dashboard/foundation/shell/ and site/src/shell.css.
Preact, native dialogs and anchors own behavior. No React, Radix or cmdk
runtime is imported; owner target sizes and WAI-ARIA behavior override upstream.

PR-2 reimplements MIT overlay visual anatomy from this same commit:
web/src/components/design-system/Dialog/Dialog.tsx,
web/src/components/ui/{dialog,alert-dialog,sheet,dropdown-menu}.tsx.
Follow-up measurements also use
web/src/components/design-system/DropdownMenu/DropdownMenu.tsx and
web/src/components/design-system/ConfirmationDialogController/ConfirmationDialogController.tsx.
Confirm state anatomy also uses web/src/components/ui/ConfirmDialog.tsx and
web/src/components/design-system/Alert/Alert.tsx at the same pinned commit.
Approved unavailable-state measurements additionally use actual
web/src/components/design-system/ControlledDropdownMenu/ControlledDropdownMenu.tsx,
web/src/components/table/peek.tsx,
web/src/components/ObservabilityEntityDetailHeader/ObservabilityEntityDetailHeader.tsx,
and web/src/features/events/components/MobileFiltersSheet.tsx.
Destination: local/dashboard/foundation/overlays/, site/src/ui/ui.css and
local/dashboard/components/console-style.ts. Native dialog/popover and Preact
own behavior; no React, Radix or Floating UI code is imported.

PR-1 also reimplements the anatomy/variants of these MIT files at the same SHA:
web/src/components/design-system/{Button/Button,IconButton/IconButton,
Badge/Badge,Tag/Tag,Input/Input,SearchInput/SearchInput,SelectInput/SelectInput,
Checkbox/Checkbox,TextLink/TextLink,KeyboardShortcut/KeyboardShortcut,Spinner/Spinner}.tsx,
web/src/components/design-system/internal/InputControl/InputControl.tsx,
web/src/components/ui/{StatusBadge/StatusBadge,skeleton}.tsx.
Destination: local/dashboard/foundation/controls/. React, Radix and cmdk
implementations are not included; native Preact controls own behavior.
The unmodified pinned MIT React reference renderer is external-only and is not shipped.
Additional Tailwind palette values: red-50/100/800 and yellow-50/100/800.

Source: https://github.com/langfuse/langfuse
Commit: 69181812b87169df157841fce1314ec96ecd2c5a
Copied file: web/src/styles/globals.css (semantic colors, category colors,
type roles and radii). Destination: local/dashboard/foundation/tokens.css.
Changes: --lf- namespace, full CSS color values, light-dark() and html[data-theme]
integration, pixel metrics, no Tailwind utilities or resets. Control height
32px desktop / 44px touch is Skillar policy, not an upstream guarantee.
No ee/, web/src/ee/, worker/src/ee/, packages/shared/src/server/ee/, React,
Radix, cmdk, logos or customer data were copied.

Copyright (c) 2023-2026 ClickHouse, Inc.
MIT Expat License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Tailwind CSS palette constants
-----------------------------
Source: https://github.com/tailwindlabs/tailwindcss/tree/v4.2.2
Copied file: packages/tailwindcss/theme.css (green-800, blue-800, orange-800,
gray-500, gray-400 only). These resolve the Langfuse JSON token references;
no Tailwind runtime, preflight, utilities or framework dependency is included.
Changes: values inlined into --lf-json-value-* light/dark colors.

Copyright (c) Tailwind Labs, Inc.
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

IBM Plex Mono Regular
---------------------
Source: https://static-jp.langfuse.com/_next/static/media/IBMPlexMono_Regular-s.p.3hmq2kbtvhp_o.woff2
Unmodified font embedded in foundation/tokens.css under the CSS family plexMono.
License source: https://github.com/IBM/plex/blob/master/LICENSE.txt

Copyright © 2017 IBM Corp. with Reserved Font Name "Plex"

This Font Software is licensed under the SIL Open Font License, Version 1.1.

This license is copied below, and is also available with a FAQ at: http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

LobeHub Icons (agent marks on the landing page)
-----------------------------------------------
Source: https://github.com/lobehub/lobe-icons, @lobehub/icons-static-svg 1.107.0,
files under site/public/home/agents/. MIT License, Copyright (c) 2023 LobeHub.
The names and marks belong to their owners; the file license grants no trademark rights.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
