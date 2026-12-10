python3 - <<'EOF'
p='packages/core/content-manager/admin/src/components/tests/Widgets.test.tsx'
s=open(p).read()
s=s.replace("""import { useGetCountDocumentsQuery } from '@strapi/admin/strapi-admin';
import { render, screen } from '@tests/utils';

import { ChartEntriesWidget } from '../Widgets';
""","""import { useGetCountDocumentsQuery } from '@strapi/admin/strapi-admin';
import { render, screen } from '@tests/utils';

import { useGetRecentDocumentsQuery } from '../../services/homepage';
import { ChartEntriesWidget, LastEditedWidget } from '../Widgets';
""",1)
s=s.replace("""  useGetCountDocumentsQuery: jest.fn(),
  adminApi""","""  useGetCountDocumentsQuery: jest.fn(),
  useTracking: () => ({ trackUsage: jest.fn() }),
  adminApi""",1)
s=s.replace("""describe('ChartEntriesWidget', () => {""","""jest.mock('../../services/homepage', () => ({
  useGetRecentDocumentsQuery: jest.fn(),
}));

describe('LastEditedWidget', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders "Untitled" for a document with an empty title', () => {
    jest.mocked(useGetRecentDocumentsQuery).mockReturnValue({
      isLoading: false,
      error: undefined,
      data: [
        {
          documentId: 'kgrflzvnqqpiqa94y9bbkx9x',
          locale: null,
          title: '',
          contentTypeUid: 'api::article.article',
          contentTypeDisplayName: 'Article',
          kind: 'collectionType',
          updatedAt: '2026-11-09T10:30:00.000Z',
          publishedAt: null,
          status: undefined,
        },
      ],
    } as unknown as ReturnType<typeof useGetRecentDocumentsQuery>);
    render(<LastEditedWidget />);

    expect(screen.getAllByText('Untitled').length).toBeGreaterThan(0);
    expect(screen.queryByText('kgrflzvnqqpiqa94y9bbkx9x')).not.toBeInTheDocument();
  });
});

describe('ChartEntriesWidget', () => {""",1)
open(p,'w').write(s)
EOF
ls node_modules >/dev/null 2>&1 && echo has_modules; (yarn jest --version 2>/dev/null; true)